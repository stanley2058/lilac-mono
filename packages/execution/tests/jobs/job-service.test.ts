import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from "bun:test";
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
import { localRunner, RunnerFailure, RunnerProcess } from "@stanley2058/lilac-remote-runner";
import { Panic, Result, type Result as ResultType } from "better-result";

import { LOCAL_TARGET } from "../../src/command-target";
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
    target: LOCAL_TARGET,
    spec: {
      args: ["bash", "-c", command],
      cwd: tmpdir(),
      env: process.env,
      inheritEnv: false,
      killTree: false,
    },
    cwd: tmpdir(),
    literalSecrets,
    redactedCommand: command,
  };
}

const diskFull = () => new JobStoreFailed({ code: "SQLITE_FULL", message: "disk full" });

describe("JobService", () => {
  let dir: string;
  let store: SqliteJobStore;
  let service: JobService;
  const services: JobService[] = [];

  function createService(
    options: Partial<ConstructorParameters<typeof JobService>[0]> = {},
  ): JobService {
    const created = new JobService({ store, logDir: path.join(dir, "logs"), ...options });
    services.push(created);
    return created;
  }

  function untilEnded(target: JobService, jobId: string): Promise<JobRecord> {
    const current = () => store.get(jobId).unwrap();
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
    const job = (await start(service, "printf output")).unwrap();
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
    const job = (await start(service, "printf kept")).unwrap();
    await untilEnded(service, job.jobId);
    createService().reconcileAfterRestart();
    expect(readdirSync(logDir)).toEqual([`${job.jobId}.log`]);
  });

  describe("adoption", () => {
    async function adopt(target: JobService, outputEnded: Promise<JobCaptureOutcome>) {
      const candidate = target.createCandidate();
      await candidate.output.append("stdout", "early\n");
      await candidate.prepare();
      const { spec } = launch("true");
      const command = (await localRunner.spawn(spec)).unwrap();
      return candidate.adopt({
        owner,
        toolCallId: crypto.randomUUID(),
        label: "adopted",
        redactedCommand: "true",
        cwd: tmpdir(),
        startedAt: Date.now(),
        process: { command, isRemote: false, outputEnded },
      });
    }

    it("reports a Panic of the output capture and records no success", async () => {
      const reported = Promise.withResolvers<Panic>();
      const target = createService({ reportPanic: reported.resolve });
      const panic = new Panic({ message: "capture invariant" });
      const job = (await adopt(target, Promise.resolve({ kind: "panic", panic }))).unwrap();
      expect(await reported.promise).toBe(panic);
      expect(store.get(job.jobId).unwrap()?.status).toBe("running");
    });

    it("says in the log when output could not be read", async () => {
      const job = (await adopt(service, Promise.resolve({ kind: "incomplete" }))).unwrap();
      await untilEnded(service, job.jobId);
      expect(readFileSync(path.join(dir, "logs", `${job.jobId}.log`), "utf8")).toBe(
        "early\n\n[Output capture ended early, so output may be missing]\n",
      );
      expect(store.get(job.jobId).unwrap()?.outputTruncated).toBe(true);
    });

    it("reports a Panic that comes after the job stopped waiting for output", async () => {
      const reported = Promise.withResolvers<Panic>();
      const target = createService({ reportPanic: reported.resolve });
      const capture = Promise.withResolvers<JobCaptureOutcome>();
      const job = (await adopt(target, capture.promise)).unwrap();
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
    const job = (await start(retained, "true")).unwrap();
    await untilEnded(retained, job.jobId);
    retained.acknowledgeEvents([job.jobId]);
    const intervals = spyOn(globalThis, "setInterval");
    try {
      retained.startWakes({
        port: {
          deliver: async () => Result.ok<JobWakeDelivery>("accepted"),
          isUnfinished: () => Result.ok(false),
        },
        isSessionBusy: () => true,
      });
      const retentionTick = intervals.mock.calls[0]?.[0];
      expect(typeof retentionTick).toBe("function");
      now = (store.get(job.jobId).unwrap()?.endedAt ?? now) + JOB_LIMITS.retentionMs + 1;
      if (typeof retentionTick === "function") retentionTick();
      expect(store.get(job.jobId).unwrap()).toBeNull();
    } finally {
      intervals.mockRestore();
    }
  });

  it("holds the request while an await job runs and leaves an event when it exits", async () => {
    const job = (await start(service, "echo done; exit 3")).unwrap();
    const ended = await untilEnded(service, job.jobId);

    expect(ended.status).toBe("exited");
    expect(ended.exitCode).toBe(3);
    expect(service.hasActiveAwait(owner.requestId)).toBe(false);
    const events = (await service.pendingEvents(owner.sessionId))!;
    expect(events.map((event) => event.job.jobId)).toEqual([job.jobId]);
    expect(events[0]?.outputTail).toContain("done");
  });

  it("reports an await job as held until it ends", async () => {
    const job = (await start(service, "sleep 60")).unwrap();
    expect(service.hasActiveAwait(owner.requestId)).toBe(true);
    await service.stopAwaitJobs(owner.requestId, "user_stop");
    const ended = await untilEnded(service, job.jobId);
    expect(ended.stopReason).toBe("user_stop");
    expect(service.hasActiveAwait(owner.requestId)).toBe(false);
  });

  it("returns the existing job when a recovered tool call replays its launch", async () => {
    const first = (await start(service, "sleep 60", { toolCallId: "call-1" })).unwrap();
    const second = (await start(service, "sleep 60", { toolCallId: "call-1" })).unwrap();
    expect(second.jobId).toBe(first.jobId);
    expect(store.listActive().unwrap()).toHaveLength(1);
  });

  it("never writes a secret to the job log, even across output chunks", async () => {
    const secret = "s3cr3t-token-value";
    const job = (
      await start(service, `printf 's3cr3t-'; sleep 0.05; printf 'token-value\\n'`, {
        literalSecrets: [secret],
      })
    ).unwrap();
    await untilEnded(service, job.jobId);
    const log = readFileSync(path.join(dir, "logs", `${job.jobId}.log`), "utf8");
    expect(log).not.toContain(secret);
    const read = (await service.read(owner.sessionId, job.jobId, {})).unwrap();
    expect(read.output.output).not.toContain(secret);
  });

  it("shows a running job's output before the job ends", async () => {
    const job = (
      await start(service, "printf 'listening on :3000\\n'; sleep 60", {
        mode: "service",
        literalSecrets: ["a-secret-longer-than-the-output-line-so-far"],
      })
    ).unwrap();
    await untilLogContains(job.jobId, "listening on :3000");
    const read = (await service.read(owner.sessionId, job.jobId, {})).unwrap();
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
      const job = (
        await capped.start({
          owner,
          toolCallId: crypto.randomUUID(),
          mode: "await",
          label: "build",
          launch: command,
        })
      ).unwrap();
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
      const [event] = (await capped.pendingEvents(owner.sessionId))!.filter(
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
    const job = (
      await start(capped, `${fill}; echo 'error: no such file' >&2; ${fill}; echo; echo done`)
    ).unwrap();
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
    const job = (await start(capped, `head -c ${size} /dev/zero | tr '\\0' 'x'`)).unwrap();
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
      const job = (
        await start(service, "head -c 2097152 /dev/zero | tr '\\0' 'x'; echo last; exit 3")
      ).unwrap();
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
    const job = (await start(service, `cat ${file}`)).unwrap();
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
    const [event] = (await service.pendingEvents(owner.sessionId))!;
    expect(event?.outputTail).not.toContain("\ufffd");
  });

  it("stops a job on request without leaving an event for the agent", async () => {
    const job = (await start(service, "sleep 60", { mode: "service" })).unwrap();
    const stopped = (await service.stop(owner.sessionId, job.jobId)).unwrap();
    expect(stopped.status).toBe("stopped");
    expect(stopped.stopReason).toBe("job_stop");
    expect(await service.pendingEvents(owner.sessionId)).toEqual([]);
  });

  it("kills children the command left behind when it exits", async () => {
    const job = (await start(service, "sleep 300 & echo $!", { mode: "service" })).unwrap();
    await untilEnded(service, job.jobId);
    const read = (await service.read(owner.sessionId, job.jobId, {})).unwrap();
    const childPid = Number.parseInt(read.output.output, 10);
    expect(childPid).toBeGreaterThan(0);
    // The killed child is an orphan, so it stays listed until init reaps it.
    await untilProcessExits(childPid);
  });

  it("rejects reads and stops from another session", async () => {
    const job = (await start(service, "sleep 60")).unwrap();
    const denied = await service.stop("native:other", job.jobId);
    expect(denied.match({ ok: () => "ok", err: (error) => error._tag })).toBe("JobNotFound");
    expect(store.get(job.jobId).unwrap()?.status).toBe("running");
  });

  it("ends a job whose start could not be recorded", async () => {
    const failOnce = () =>
      spyOn(store, "markRunning").mockImplementationOnce(() =>
        Result.err(
          new JobStoreFailed({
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
    const job = (await start(service, "echo FAILED 3 tests; exit 1")).unwrap();
    await untilEnded(service, job.jobId);
    rmSync(path.join(dir, "logs", `${job.jobId}.log`));
    expect(await service.pendingEvents(owner.sessionId)).toMatchObject([
      { outputTail: "[Job output could not be read]", outputTailTruncated: true },
    ]);
  });

  it("enforces the per-session running limit", async () => {
    for (let index = 0; index < JOB_LIMITS.maxRunningPerSession; index += 1) {
      (await start(service, "sleep 60")).unwrap();
    }
    const refused = await start(service, "sleep 60");
    expect(refused.match({ ok: () => "ok", err: (error) => error._tag })).toBe(
      "JobCapacityExceeded",
    );
  });

  it("applies the time limit while the command is still starting", async () => {
    const spawn = spyOn(localRunner, "spawn").mockImplementation(async (_spec, signal) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      signal?.addEventListener("abort", () => resolve());
      await promise;
      return Result.err(
        new RunnerFailure({ phase: "connect", code: "ABORT_ERR", message: "aborted" }),
      );
    });
    const notified = jest.fn();
    service.subscribe(notified);
    const job = (await start(service, "true", { timeoutMs: 50 })).unwrap();
    spawn.mockRestore();
    expect(job).toMatchObject({ status: "timed_out", stopReason: "time_limit" });
    expect(notified).toHaveBeenCalled();
  });

  it("records a job as lost when the host does not confirm that a stop prevented the start", async () => {
    using _spawn = spyOn(localRunner, "spawn").mockImplementation(async (_spec, signal) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      signal?.addEventListener("abort", () => resolve());
      await promise;
      return Result.err(
        new RunnerFailure({ phase: "lost", code: "ECONNLOST", message: "not confirmed" }),
      );
    });
    const options = { timeoutMs: 50, toolCallId: "unconfirmed" };
    expect((await start(service, "true", options)).isErr()).toBeTrue();
    expect((await start(service, "true", options)).unwrap()).toMatchObject({
      status: "lost",
      stopReason: "connection_lost",
    });
  });

  it("records a job as lost when the connection drops before the start is confirmed", async () => {
    using _spawn = spyOn(localRunner, "spawn").mockImplementation(async () =>
      Result.err(new RunnerFailure({ phase: "lost", code: "ECONNLOST", message: "gone" })),
    );
    const failed = await start(service, "true", { toolCallId: "lost" });
    expect(failed).toMatchObject({
      error: { message: expect.stringContaining("may have partly") },
    });
    const again = (await start(service, "true", { toolCallId: "lost" })).unwrap();
    expect(again).toMatchObject({ status: "lost", stopReason: "connection_lost", exitCode: null });
  });

  it("counts the time that a command needed to start toward its time limit", async () => {
    let now = Date.now();
    const slow = createService({ now: () => now });
    const { spec } = launch("sleep 60");
    const command = (await localRunner.spawn(spec)).unwrap();
    using _spawn = spyOn(localRunner, "spawn").mockImplementation(async () => {
      now += 60_000;
      return Result.ok(command);
    });
    const job = (await start(slow, "sleep 60", { timeoutMs: 60_000 })).unwrap();
    expect(await untilEnded(slow, job.jobId)).toMatchObject({ status: "timed_out" });
  });

  function lostCommand(whenStopped: (command: RunnerProcess) => void): RunnerProcess {
    const ignore = () => undefined;
    const command: RunnerProcess = new RunnerProcess(
      1,
      { acknowledge: ignore, terminate: () => whenStopped(command), kill: ignore, release: ignore },
      ignore,
    );
    return command;
  }

  it("does not call a job stopped when the connection drops before the command ends", async () => {
    using _spawn = spyOn(localRunner, "spawn").mockImplementation(async () =>
      Result.ok(lostCommand((command) => command.lose())),
    );
    const job = (await start(service, "true")).unwrap();
    const stopped = (await service.stop(owner.sessionId, job.jobId)).unwrap();
    expect(stopped).toMatchObject({ status: "lost", stopReason: "connection_lost" });
  });

  it("does not call a job stopped when Core gives up before the command ends", async () => {
    using _spawn = spyOn(localRunner, "spawn").mockImplementation(async () =>
      Result.ok(lostCommand((command) => command.release())),
    );
    const job = (await start(service, "true")).unwrap();
    const stopped = (await service.stop(owner.sessionId, job.jobId)).unwrap();
    expect(stopped).toMatchObject({ status: "lost", stopReason: "connection_lost" });
  });

  it("waits at shutdown for a job whose start has just failed", async () => {
    const spawning = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();
    using _spawn = spyOn(localRunner, "spawn").mockImplementation(async () => {
      spawning.resolve();
      await failed.promise;
      return Result.err(new RunnerFailure({ phase: "reply", code: "ENOENT", message: "no bash" }));
    });
    const starting = start(service, "true");
    await spawning.promise;
    failed.resolve();
    // The service sees the failure within these turns, but closing the log needs real I/O.
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    await service.close();
    const [log] = readdirSync(path.join(dir, "logs"));
    expect(store.get(path.parse(log!).name).unwrap()?.status).toBe("failed");
    expect((await starting).isErr()).toBeTrue();
  });

  it("waits at shutdown for a job whose start cannot be recorded", async () => {
    const closed = Promise.withResolvers<JobRecord | null>();
    using _marked = spyOn(store, "markRunning").mockImplementationOnce((jobId) => {
      void service.close().then(() => closed.resolve(store.get(jobId).unwrap()));
      return Result.err(new JobStoreFailed({ code: "SQLITE_FULL", message: "disk full" }));
    });
    expect((await start(service, "sleep 60")).isErr()).toBeTrue();
    expect((await closed.promise)?.status).toBe("failed");
  });

  it("closes the output of a job that is lost while a stop cancels its start", async () => {
    using _spawn = spyOn(localRunner, "spawn").mockImplementation(async (_spec, signal) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      signal?.addEventListener("abort", () => resolve());
      await promise;
      return Result.ok(lostCommand((command) => command.lose()));
    });
    const options = { timeoutMs: 50, toolCallId: "lost-start" };
    expect((await start(service, "true", options)).isErr()).toBeTrue();
    const job = (await start(service, "true", options)).unwrap();
    expect(job).toMatchObject({ status: "lost", stopReason: "connection_lost" });
    const logPath = path.join(dir, "logs", `${job.jobId}.log`);
    const open = readdirSync("/proc/self/fd").filter((entry) => {
      try {
        return readlinkSync(`/proc/self/fd/${entry}`) === logPath;
      } catch {
        return false;
      }
    });
    expect(open).toEqual([]);
  });

  it("leaves a job that starts while Core closes for the next start", async () => {
    const closing = createService();
    using _spawn = spyOn(localRunner, "spawn").mockImplementation(async (_spec, signal) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      signal?.addEventListener("abort", () => resolve());
      await promise;
      void closing.close();
      return Result.ok(lostCommand((command) => command.lose()));
    });
    const job = (await start(closing, "true", { timeoutMs: 50 })).unwrap();
    expect(job.status).toBe("starting");
  });

  it("does not report success when the end of the output is lost", async () => {
    using _spawn = spyOn(localRunner, "spawn").mockImplementation(async () => {
      const ignore = () => undefined;
      const command = new RunnerProcess(
        1,
        { acknowledge: ignore, terminate: ignore, kill: ignore, release: ignore },
        ignore,
      );
      command.receiveExit({ code: 0, signal: null });
      command.lose();
      return Result.ok(command);
    });
    const job = (await start(service, "true")).unwrap();
    expect(await untilEnded(service, job.jobId)).toMatchObject({
      status: "lost",
      stopReason: "connection_lost",
      exitCode: null,
    });
  });

  it("stops a job at its time limit and tells the agent", async () => {
    const job = (await start(service, "sleep 60", { timeoutMs: 50 })).unwrap();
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
    const job = (await start(service, "sleep 60", { mode: "service", owner: childOwner })).unwrap();
    await service.onRunSettled({
      requestId: childOwner.requestId,
      sessionId: childOwner.sessionId,
      isPrimary: false,
    });
    const ended = store.get(job.jobId).unwrap();
    expect(ended?.stopReason).toBe("subagent_ended");
    expect(ended?.delivery).toBe("suppressed");
  });

  it("stops every job in a session silently and discards undelivered events", async () => {
    const running = (await start(service, "sleep 60", { mode: "service" })).unwrap();
    const finished = (await start(service, "true", { mode: "service" })).unwrap();
    await untilEnded(service, finished.jobId);
    expect(service.hasPendingEvents(owner.sessionId)).toBe(true);

    await service.stopSession(owner.sessionId, "thread_settled");

    expect(store.get(running.jobId).unwrap()?.stopReason).toBe("thread_settled");
    expect(service.hasPendingEvents(owner.sessionId)).toBe(false);
  });

  it("discards only the jobs of the given requests", async () => {
    const discardedOwner = { ...owner, requestId: "request-2" };
    const kept = (await start(service, "sleep 60", { mode: "service" })).unwrap();
    const running = (
      await start(service, "sleep 60", { mode: "service", owner: discardedOwner })
    ).unwrap();
    const ended = (
      await start(service, "true", { mode: "service", owner: discardedOwner })
    ).unwrap();
    await untilEnded(service, ended.jobId);

    (await service.discardRequestJobs(owner.sessionId, ["request-2"], "thread_rewound")).unwrap();

    expect(store.get(kept.jobId).unwrap()?.status).toBe("running");
    expect(store.get(running.jobId).unwrap()).toMatchObject({
      stopReason: "thread_rewound",
      delivery: "suppressed",
    });
    expect(store.get(ended.jobId).unwrap()).toMatchObject({
      status: "exited",
      delivery: "suppressed",
    });
  });

  it("does not report a discarded job that a restart finds lost", async () => {
    const job = (await start(service, "sleep 60", { mode: "service" })).unwrap();
    using _finish = spyOn(store, "finish").mockReturnValue(Result.err(diskFull()));
    (
      await service.discardRequestJobs(owner.sessionId, [owner.requestId], "thread_rewound")
    ).unwrap();
    _finish.mockRestore();
    await service.close();

    createService().reconcileAfterRestart();

    expect(store.get(job.jobId).unwrap()).toMatchObject({ status: "lost", delivery: "suppressed" });
  });

  it("says so when it cannot discard the jobs of a request", async () => {
    const job = (await start(service, "true", { mode: "service" })).unwrap();
    await untilEnded(service, job.jobId);
    using _suppress = spyOn(store, "suppressForRequests").mockReturnValue(Result.err(diskFull()));

    const discarded = await service.discardRequestJobs(
      owner.sessionId,
      [owner.requestId],
      "thread_rewound",
    );

    expect(discarded.isErr()).toBeTrue();
  });

  describe("when the store refuses a write or a read once", () => {
    it("keeps a failed await lookup distinct from a confirmed end", () => {
      using _read = spyOn(store, "hasActiveAwait").mockReturnValueOnce(Result.err(diskFull()));
      expect(service.hasActiveAwait(owner.requestId)).toBeNull();
      expect(service.hasActiveAwait(owner.requestId)).toBe(false);
    });

    it("distinguishes a failed pending event lookup from an empty list", async () => {
      using _read = spyOn(store, "listPending")
        .mockReturnValueOnce(Result.err(diskFull()))
        .mockReturnValueOnce(Result.err(diskFull()));
      expect(service.hasPendingEvents(owner.sessionId)).toBe(true);
      expect(await service.pendingEvents(owner.sessionId)).toBeNull();
      expect(await service.pendingEvents(owner.sessionId)).toEqual([]);
    });

    it("stores the end of an await job later, so that its request goes on", async () => {
      using finish = spyOn(store, "finish").mockReturnValueOnce(Result.err(diskFull()));
      const job = (await start(service, "exit 3")).unwrap();
      const ended = await untilEnded(service, job.jobId);

      expect(finish).toHaveBeenCalledTimes(2);
      expect(ended).toMatchObject({ status: "exited", exitCode: 3, delivery: "pending" });
      expect(service.hasActiveAwait(owner.requestId)).toBe(false);
    });

    it("keeps the end silent when its request stops before it is stored", async () => {
      const refused = Promise.withResolvers<void>();
      using _finish = spyOn(store, "finish").mockImplementationOnce(() => {
        refused.resolve();
        return Result.err(diskFull());
      });
      const job = (await start(service, "true")).unwrap();
      await refused.promise;
      await service.stopAwaitJobs(owner.requestId, "user_stop");

      expect(await untilEnded(service, job.jobId)).toMatchObject({ delivery: "suppressed" });
    });

    it("reports the jobs lost that it could not read at its start, and no new ones", async () => {
      const lost = (await start(service, "sleep 300", { mode: "service" })).unwrap();
      const restarted = createService();
      using _active = spyOn(store, "listActive").mockReturnValueOnce(Result.err(diskFull()));
      restarted.reconcileAfterRestart();
      const own = (await start(restarted, "sleep 300", { mode: "service" })).unwrap();

      expect(await untilEnded(restarted, lost.jobId)).toMatchObject({
        status: "lost",
        delivery: "pending",
      });
      expect(store.get(own.jobId).unwrap()?.status).toBe("running");
    });
  });

  it("tells no other request of an await job while its own request is unfinished", async () => {
    let unfinished: ResultType<readonly string[], Error> = Result.ok([owner.requestId]);
    const shared = createService({ unfinishedRequestIds: () => unfinished });
    const job = (await start(shared, "true")).unwrap();
    await untilEnded(shared, job.jobId);
    const own = { requestId: owner.requestId, read: new Set<string>() };
    const other = { requestId: "request-2", read: new Set<string>() };
    const heardBy = async (reader: typeof own) =>
      (await shared.pendingEvents(owner.sessionId, reader))?.map((event) => event.job.jobId);

    expect(await heardBy(own)).toEqual([job.jobId]);
    expect(await heardBy(other)).toEqual([]);
    expect(shared.hasPendingEvents(owner.sessionId, other)).toBe(false);

    unfinished = Result.err(new Error("disk I/O error"));
    expect(await shared.pendingEvents(owner.sessionId, other)).toBeNull();

    unfinished = Result.ok([]);
    expect(await heardBy(other)).toEqual([job.jobId]);
  });

  describe("after a restart", () => {
    it("kills what it can identify and reports the job lost", async () => {
      const job = (await start(service, "sleep 300", { mode: "service" })).unwrap();
      const running = store.get(job.jobId).unwrap();
      expect(running?.pid).toBeGreaterThan(0);

      // A second service over the same store sees what a new process would after a crash.
      const restarted = createService();
      restarted.reconcileAfterRestart();

      const lost = store.get(job.jobId).unwrap();
      expect(lost?.status).toBe("lost");
      expect(lost?.delivery).toBe("pending");
      expect(service.hasPendingEvents(owner.sessionId)).toBe(true);
      await untilProcessExits(running?.pid ?? 0);
    });

    it("reports a launch that never recorded its process as lost", () => {
      store
        .reserve({
          jobId: "job_unrecorded",
          launchKey: "request-1:call-x",
          owner,
          toolCallId: "call-x",
          mode: "await",
          label: "unrecorded",
          command: "sleep 1",
          cwd: tmpdir(),
          deadlineAt: Date.now() + 1000,
        })
        .unwrap();
      createService().reconcileAfterRestart();
      expect(store.get("job_unrecorded").unwrap()?.status).toBe("lost");
    });

    it("returns the lost job when the recovered run replays the launch", async () => {
      const job = (await start(service, "sleep 300", { toolCallId: "call-replay" })).unwrap();
      const restarted = createService();
      restarted.reconcileAfterRestart();
      const replayed = (
        await start(restarted, "sleep 300", { toolCallId: "call-replay" })
      ).unwrap();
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
    const job = (
      await startInProcess(service, async () => ({ stdout: "out", stderr: "err", exitCode: 2 }))
    ).unwrap();
    expect(job.pid).toBeNull();
    const ended = await untilEnded(service, job.jobId);
    expect(ended.status).toBe("exited");
    expect(ended.exitCode).toBe(2);
    const read = (await service.read(owner.sessionId, job.jobId, {})).unwrap();
    expect(read.output.output).toBe("out\nerr");
    expect(service.hasActiveAwait(owner.requestId)).toBe(false);
  });

  it("aborts an in-process command when the job is stopped", async () => {
    const aborted = Promise.withResolvers<void>();
    const job = (
      await startInProcess(
        service,
        (signal) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => {
              aborted.resolve();
              resolve({ stdout: "", stderr: "aborted", exitCode: 130 });
            });
          }),
      )
    ).unwrap();
    expect(service.hasActiveAwait(owner.requestId)).toBe(true);
    const stopped = (await service.stop(owner.sessionId, job.jobId)).unwrap();
    await aborted.promise;
    expect(stopped.status).toBe("stopped");
    expect(stopped.stopReason).toBe("job_stop");
  });

  it("reports an in-process command that throws as a failed exit", async () => {
    const job = (
      await startInProcess(service, () => Promise.reject(new Error("sandbox broke")))
    ).unwrap();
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
    const job = (await startInProcess(reporting, () => Promise.reject(defect))).unwrap();
    expect(await reported.promise).toBe(defect);
    expect(store.get(job.jobId).unwrap()?.status).toBe("running");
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

    async function untilWakeAccepted(jobId: string) {
      while (!store.get(jobId).unwrap()?.wakeAccepted) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }

    function wakeService(input: {
      busy?: () => boolean;
      outcome?: JobWakeDelivery;
      isUnfinished?: (wakeId: string) => ResultType<boolean, Error>;
      wakeRetryDelaysMs?: readonly number[];
    }): {
      service: JobService;
      delivered: Delivered[];
      next: () => Promise<Delivered>;
    } {
      const delivered: Delivered[] = [];
      const waiters: ((value: Delivered) => void)[] = [];
      const { wakeRetryDelaysMs } = input;
      const created = createService(wakeRetryDelaysMs ? { wakeRetryDelaysMs } : {});
      created.startWakes({
        isSessionBusy: input.busy ?? (() => false),
        port: {
          deliver: async ({ wakeId, sessionId, jobs }) => {
            const entry = { wakeId, sessionId, jobIds: jobs.map((job) => job.jobId) };
            delivered.push(entry);
            waiters.shift()?.(entry);
            return Result.ok(input.outcome ?? "accepted");
          },
          isUnfinished: ({ wakeId }) => input.isUnfinished?.(wakeId) ?? Result.ok(false),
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
      const first = (await start(wakes.service, "true", { mode: "service" })).unwrap();
      const second = (await start(wakes.service, "true", { mode: "service" })).unwrap();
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
      const job = (await start(wakes.service, "true", { mode: "service" })).unwrap();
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

    it("keeps waking for new completions beyond the old limit, even from a spent database", async () => {
      shortenWakeDebounce();
      const db = new Database(path.join(dir, "jobs.db"));
      db.query("INSERT INTO background_job_wake_budgets VALUES (?, 10)").run(owner.sessionId);
      db.close();
      const wakes = wakeService({});
      for (let index = 0; index < 12; index++) {
        const received = wakes.next();
        const job = (await start(wakes.service, "true", { mode: "service" })).unwrap();
        expect((await received).jobIds).toEqual([job.jobId]);
        expect(wakes.service.acknowledgeEvents([job.jobId])).toBe(true);
      }
      expect(new Set(wakes.delivered.map((wake) => wake.wakeId)).size).toBe(12);
    });

    it("drops the event when the destination is gone for good", async () => {
      shortenWakeDebounce();
      const wakes = wakeService({ outcome: "abandon" });
      const received = wakes.next();
      const job = (await start(wakes.service, "true", { mode: "service" })).unwrap();
      await received;
      await untilDelivery(job.jobId, "suppressed");
    });

    it("leaves events pending on a platform that cannot start a turn", async () => {
      shortenWakeDebounce();
      const wakes = wakeService({});
      const githubOwner: JobOwner = { ...owner, sessionId: "github:o/r#1", platform: "github" };
      const job = (await start(wakes.service, "true", { owner: githubOwner })).unwrap();
      await untilEnded(wakes.service, job.jobId);
      // A native wake scheduled afterwards fires after the GitHub session's flush has run.
      const received = wakes.next();
      const native = (await start(wakes.service, "true", { mode: "service" })).unwrap();
      expect((await received).jobIds).toEqual([native.jobId]);
      expect(wakes.delivered.map((entry) => entry.sessionId)).toEqual([owner.sessionId]);
      expect(wakes.service.hasPendingEvents(githubOwner.sessionId)).toBe(true);
    });

    it("leaves an await job's event for its request instead of waking the session", async () => {
      shortenWakeDebounce();
      const wakes = wakeService({});
      const awaited = (await start(wakes.service, "true", { mode: "await" })).unwrap();
      await untilEnded(wakes.service, awaited.jobId);
      // A service wake scheduled afterwards fires after the await job's flush has run.
      const received = wakes.next();
      const service = (
        await start(wakes.service, "true", {
          mode: "service",
          owner: { ...owner, sessionId: "native:other" },
        })
      ).unwrap();
      expect((await received).jobIds).toEqual([service.jobId]);
      expect(wakes.service.hasPendingEvents(owner.sessionId)).toBe(true);
    });

    it("leaves an unanswered event pending until another job wakes the session", async () => {
      shortenWakeDebounce();
      const checked = Promise.withResolvers<void>();
      let settled = false;
      const wakes = wakeService({
        busy: () => {
          if (settled) checked.resolve();
          return false;
        },
      });
      const received = wakes.next();
      const first = (await start(wakes.service, "true", { mode: "service" })).unwrap();
      const original = await received;
      settled = true;
      await wakes.service.onRunSettled({
        sessionId: owner.sessionId,
        requestId: original.wakeId,
        isPrimary: true,
      });
      await checked.promise;
      expect(wakes.delivered).toHaveLength(1);
      expect(store.get(first.jobId).unwrap()?.delivery).toBe("pending");
      const ordinaryTurn = { requestId: "next-prompt", read: new Set<string>() };
      expect(await wakes.service.pendingEvents(owner.sessionId, ordinaryTurn)).toMatchObject([
        { job: { jobId: first.jobId } },
      ]);
      const next = wakes.next();
      const second = (await start(wakes.service, "true", { mode: "service" })).unwrap();
      const later = await next;
      expect(later.wakeId).not.toBe(original.wakeId);
      expect(later.jobIds).toEqual([second.jobId]);
      const events = (await wakes.service.pendingEvents(owner.sessionId))!;
      expect(new Set(events.map(({ job }) => job.jobId))).toEqual(
        new Set([first.jobId, second.jobId]),
      );
    });

    it("makes no other wake until the run of the last one has ended", async () => {
      shortenWakeDebounce();
      let answer: ResultType<boolean, Error> = Result.ok(true);
      let looks = 0;
      const looked = Promise.withResolvers<void>();
      const failed = Promise.withResolvers<void>();
      const wakes = wakeService({
        wakeRetryDelaysMs: [1],
        busy: () => {
          looks += 1;
          if (looks === 5) looked.resolve();
          if (looks === 10) failed.resolve();
          return false;
        },
        isUnfinished: () => answer,
      });
      const first = wakes.next();
      (await start(wakes.service, "true", { mode: "service" })).unwrap();
      const { wakeId } = await first;

      const later = (await start(wakes.service, "true", { mode: "service" })).unwrap();
      await untilEnded(wakes.service, later.jobId);
      await looked.promise;
      answer = Result.err(new Error("disk I/O error"));
      await failed.promise;
      expect(wakes.delivered.map((wake) => wake.wakeId)).toEqual([wakeId]);

      const second = wakes.next();
      answer = Result.ok(false);
      expect((await second).jobIds).toContain(later.jobId);
      expect(wakes.delivered[1]?.wakeId).not.toBe(wakeId);
    });

    it("waits after a restart for the wake of one job before it wakes for another", async () => {
      shortenWakeDebounce();
      const wakes = wakeService({});
      const received = wakes.next();
      (await start(wakes.service, "true", { mode: "service" })).unwrap();
      const original = await received;
      await untilWakeAccepted(original.jobIds[0]!);
      await wakes.service.close();
      const unwoken = (await start(service, "true", { mode: "service" })).unwrap();
      await untilEnded(service, unwoken.jobId);

      const asked: string[] = [];
      const again = Promise.withResolvers<void>();
      const restarted = wakeService({
        wakeRetryDelaysMs: [1],
        isUnfinished: (wakeId) => {
          asked.push(wakeId);
          if (asked.length === 3) again.resolve();
          return Result.ok(asked.length <= 3);
        },
      });
      const next = restarted.next();
      await again.promise;
      expect(restarted.delivered).toEqual([]);
      expect(new Set(asked)).toEqual(new Set([original.wakeId]));
      expect((await next).wakeId).not.toBe(original.wakeId);
    });

    it("retries unavailable delivery under one ID and keeps using the longest delay", async () => {
      const setTimer = globalThis.setTimeout;
      const wakeRetryDelaysMs = [1_001, 1_002, 1_003];
      const delays: number[] = [];
      const shorten = (handler: () => void, delayMs = 0) => {
        const isRetry = wakeRetryDelaysMs.includes(delayMs);
        if (isRetry) delays.push(delayMs);
        const isWake = isRetry || delayMs === JOB_LIMITS.wakeDebounceMs;
        return setTimer(handler, isWake ? 0 : delayMs);
      };
      timers = spyOn(globalThis, "setTimeout").mockImplementation(Object.assign(shorten, setTimer));
      const created = createService({ wakeRetryDelaysMs });
      const fifth = Promise.withResolvers<void>();
      const ids: string[] = [];
      created.startWakes({
        isSessionBusy: () => false,
        port: {
          deliver: async ({ wakeId }) => {
            ids.push(wakeId);
            if (ids.length < 5) return Result.ok("unavailable");
            fifth.resolve();
            return Result.ok("accepted");
          },
          isUnfinished: () => Result.ok(false),
        },
      });

      (await start(created, "true", { mode: "service" })).unwrap();
      await fifth.promise;

      expect(new Set(ids).size).toBe(1);
      expect(delays).toEqual([1_001, 1_002, 1_003, 1_003]);
    });

    it("does not wake a session whose user stopped it until a person writes", async () => {
      shortenWakeDebounce();
      const wakes = wakeService({});
      wakes.service.holdWakes(owner.sessionId);
      const job = (await start(wakes.service, "true", { mode: "service" })).unwrap();
      await untilEnded(wakes.service, job.jobId);
      // A wake of another session scheduled afterwards fires after the held one would have.
      const other = wakes.next();
      await start(wakes.service, "true", {
        mode: "service",
        owner: { ...owner, sessionId: "native:other" },
      });
      expect((await other).sessionId).toBe("native:other");
      expect(wakes.service.hasPendingEvents(owner.sessionId)).toBe(true);

      wakes.service.noteUserInput(owner.sessionId);
      const received = wakes.next();
      await wakes.service.onRunSettled({
        requestId: "r",
        sessionId: owner.sessionId,
        isPrimary: true,
      });
      expect((await received).jobIds).toEqual([job.jobId]);
    });

    it("keeps the hold of a stopped session over a restart", async () => {
      shortenWakeDebounce();
      const wakes = wakeService({ outcome: "unavailable" });
      const received = wakes.next();
      (await start(wakes.service, "true", { mode: "service" })).unwrap();
      await received;
      wakes.service.holdWakes(owner.sessionId);
      await wakes.service.close();

      const restarted = wakeService({});
      const other = restarted.next();
      await start(restarted.service, "true", {
        mode: "service",
        owner: { ...owner, sessionId: "native:other" },
      });
      expect((await other).sessionId).toBe("native:other");
      expect(restarted.delivered).toHaveLength(1);
    });

    it.each(["listPending", "claimWake"] as const)(
      "wakes after %s failed once",
      async (operation) => {
        const setTimer = globalThis.setTimeout;
        const shortened: readonly unknown[] = [JOB_LIMITS.wakeDebounceMs, JOB_LIMITS.storeRetryMs];
        const shorten = (handler: () => void, delayMs?: number) =>
          setTimer(handler, shortened.includes(delayMs) ? 0 : delayMs);
        timers = spyOn(globalThis, "setTimeout").mockImplementation(
          Object.assign(shorten, setTimer),
        );
        const wakes = wakeService({});
        const received = wakes.next();
        using refused = spyOn(store, operation).mockImplementationOnce(() =>
          Result.err(diskFull()),
        );
        const job = (await start(wakes.service, "true", { mode: "service" })).unwrap();
        expect((await received).jobIds).toEqual([job.jobId]);
        expect(refused).toHaveBeenCalled();
      },
    );

    it("does not redeliver an accepted wake after restart even without a surface receipt", async () => {
      shortenWakeDebounce();
      const wakes = wakeService({});
      const received = wakes.next();
      const first = (await start(wakes.service, "true", { mode: "service" })).unwrap();
      await received;
      await untilWakeAccepted(first.jobId);
      await wakes.service.close();
      expect(store.get(first.jobId).unwrap()).toMatchObject({
        delivery: "pending",
        wakeAccepted: true,
      });

      const restarted = wakeService({});
      const receivedOther = restarted.next();
      (
        await start(restarted.service, "true", {
          mode: "service",
          owner: { ...owner, sessionId: "native:other" },
        })
      ).unwrap();
      expect((await receivedOther).sessionId).toBe("native:other");
      expect(restarted.service.hasPendingEvents(owner.sessionId)).toBe(true);
    });

    it("retries storing acceptance without sending the wake again", async () => {
      shortenWakeDebounce();
      const stored = Promise.withResolvers<void>();
      const save = store.acceptWake.bind(store);
      using refused = spyOn(store, "acceptWake")
        .mockReturnValueOnce(Result.err(diskFull()))
        .mockImplementation((sessionId, wakeId) => {
          const result = save(sessionId, wakeId);
          stored.resolve();
          return result;
        });
      const wakes = wakeService({});
      const job = (await start(wakes.service, "true", { mode: "service" })).unwrap();
      await stored.promise;
      expect(refused).toHaveBeenCalledTimes(2);
      expect(wakes.delivered).toHaveLength(1);
      expect(store.get(job.jobId).unwrap()?.wakeAccepted).toBe(true);
    });

    it("stores an in-flight acceptance during shutdown while the store is open", async () => {
      shortenWakeDebounce();
      const sending = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<ResultType<JobWakeDelivery, Error>>();
      const created = createService({});
      created.startWakes({
        isSessionBusy: () => false,
        port: {
          deliver: () => {
            sending.resolve();
            return reply.promise;
          },
          isUnfinished: () => Result.ok(false),
        },
      });
      const job = (await start(created, "true", { mode: "service" })).unwrap();
      await sending.promise;
      const closing = created.close();
      reply.resolve(Result.ok("accepted"));
      await closing;
      expect(store.get(job.jobId).unwrap()?.wakeAccepted).toBe(true);
    });

    it.each(["accepted", "abandon"] as const)(
      "keeps later jobs separate when a retry returns %s",
      async (outcome) => {
        shortenWakeDebounce();
        const input: { outcome: JobWakeDelivery } = { outcome: "unavailable" };
        const wakes = wakeService(input);
        const received = wakes.next();
        const first = (await start(wakes.service, "true", { mode: "service" })).unwrap();
        const original = await received;
        input.outcome = outcome;
        const retry = wakes.next();
        const next = wakes.next();
        const later = (await start(wakes.service, "true", { mode: "service" })).unwrap();
        expect(await retry).toEqual(original);
        input.outcome = "accepted";
        expect(original.jobIds).toEqual([first.jobId]);
        const fresh = await next;
        expect(fresh.wakeId).not.toBe(original.wakeId);
        expect(fresh.jobIds).toEqual([later.jobId]);
        await untilWakeAccepted(later.jobId);
        expect(store.get(first.jobId).unwrap()?.delivery).toBe(
          outcome === "abandon" ? "suppressed" : "pending",
        );
      },
    );

    it("retries an unavailable wake under the same ID after a restart", async () => {
      shortenWakeDebounce();
      const wakes = wakeService({ outcome: "unavailable" });
      const received = wakes.next();
      const job = (await start(wakes.service, "true", { mode: "service" })).unwrap();
      const original = await received;
      await wakes.service.close();

      const restarted = wakeService({});
      const retried = restarted.next();
      expect((await retried).wakeId).toBe(original.wakeId);
      expect(store.get(job.jobId).unwrap()?.delivery).toBe("pending");
    });
  });

  function untilDelivery(jobId: string, delivery: string): Promise<void> {
    return new Promise((resolve) => {
      const poll = () => {
        if (store.get(jobId).unwrap()?.delivery === delivery) {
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
