import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Result } from "better-result";

import { JOB_LIMITS, type JobRecord } from "../src/jobs/job-domain";
import { JobService } from "../src/jobs/job-service";
import { JobStoreFailed, SqliteJobStore } from "../src/jobs/job-store";
import { resolveRestrictedSessionTmpDir } from "@stanley2058/lilac-fs/attachment-utils";
import { bashBackgroundInputSchema } from "../src/bash-background";
import { bashToolWithCwd } from "../src/bash";
import { createJobTool, formatJobToolArgs, jobToolInputSchema } from "../src/job";

const context = {
  requestId: "request",
  requestDeliveryId: "delivery",
  sessionId: "native:thread",
  requestClient: "native",
  currentTurnUserId: "user",
  currentTurnMessageRef: { platform: "native", channelId: "thread", messageId: "message" },
};

type ToolLike = { execute?: (input: never, options: never) => unknown };

describe("bash background and the job tool", () => {
  let dir: string;
  let workspace: string;
  let store: SqliteJobStore;
  let jobs: JobService;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "lilac-job-tool-"));
    workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "lilac-job-workspace-")));
    store = new SqliteJobStore({ dbPath: path.join(dir, "jobs.db") });
    jobs = new JobService({ store, logDir: path.join(dir, "logs") });
  });

  afterEach(async () => {
    await jobs.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
    rmSync(resolveRestrictedSessionTmpDir(context.sessionId), { recursive: true, force: true });
  });

  function untilEnded(jobId: string): Promise<JobRecord> {
    return new Promise((resolve) => {
      const check = () => {
        const job = store.get(jobId).match({ ok: (value) => value, err: () => null });
        if (job && job.status !== "running" && job.status !== "starting") {
          unsubscribe();
          resolve(job);
        }
      };
      const unsubscribe = jobs.subscribe(check);
      check();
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

  function execute(
    tool: ToolLike,
    input: Record<string, unknown>,
    callContext: unknown,
    abortSignal?: AbortSignal,
  ) {
    return tool.execute!(
      input as never,
      {
        toolCallId: crypto.randomUUID(),
        messages: [],
        context: callContext,
        abortSignal,
      } as never,
    ) as Promise<Record<string, any>>;
  }

  function bash(
    input: Record<string, unknown>,
    options: {
      context?: unknown;
      modes?: readonly ["await"] | readonly ["await", "service"];
      runProfile?: string;
      detachAfterMs?: number;
      env?: Record<string, string>;
      abortSignal?: AbortSignal;
    } = {},
  ) {
    const created = bashToolWithCwd(workspace, {
      environmentProvider: async () => options.env ?? {},
      background: {
        service: jobs,
        modes: options.modes ?? ["await", "service"],
        runProfile: options.runProfile ?? "primary",
        ...(options.detachAfterMs === undefined ? {} : { detachAfterMs: options.detachAfterMs }),
      },
    }).bash;
    return execute(created, input, options.context ?? context, options.abortSignal);
  }

  function job(input: Record<string, unknown>, callContext: unknown = context) {
    return execute(createJobTool({ service: jobs }), input, callContext);
  }

  function reserve(jobId: string, mode: JobRecord["mode"], createdAt: number) {
    const reservation = store
      .reserve({
        jobId,
        launchKey: jobId,
        toolCallId: jobId,
        owner: {
          requestId: context.requestId,
          requestDeliveryId: context.requestDeliveryId,
          sessionId: context.sessionId,
          platform: "native",
          userId: context.currentTurnUserId,
          originMessageId: context.currentTurnMessageRef.messageId,
          runProfile: "primary",
        },
        mode,
        label: jobId,
        command: "true",
        cwd: workspace,
        createdAt,
        deadlineAt: createdAt + 60_000,
      })
      .unwrap();
    expect(reservation.kind).toBe("created");
  }

  it("filters the whole session before limiting the job list", async () => {
    reserve("old", "service", 1);
    store.markRunning("old", { pid: null, processStartTicks: null }).unwrap();
    reserve("new", "service", 2);
    reserve("waiting", "await", 3);
    for (let index = 0; index < 50; index++) {
      const id = `finished-${index}`;
      reserve(id, "service", index + 4);
      store
        .finish(id, {
          status: "exited",
          exitCode: 0,
          stopReason: null,
          delivery: "acknowledged",
          outputBytes: 0,
          outputTruncated: false,
        })
        .unwrap();
    }
    const first = await job({ action: "list" });
    expect(first.jobs).toHaveLength(50);
    expect(first.nextCursor).toBeDefined();
    const active = await job({ action: "list", status: "active", mode: "service" });
    expect(active.jobs.map((entry: JobRecord) => entry.jobId)).toEqual(["new", "old"]);
    expect(active.nextCursor).toBeUndefined();
    const running = await job({ action: "list", status: "running" });
    expect(running.jobs).toMatchObject([{ jobId: "old" }]);
  });

  it("pages tied start times without repeating jobs after newer starts", async () => {
    reserve("a", "service", 2);
    reserve("b", "await", 2);
    reserve("c", "service", 2);
    reserve("d", "service", 1);
    const query = { action: "list", mode: "service", limit: 1 };
    const first = await job(query);
    expect(first.jobs).toMatchObject([{ jobId: "a" }]);
    reserve("newer", "service", 3);
    const next = jobToolInputSchema.parse({ ...query, cursor: first.nextCursor, limit: 2 });
    const last = await job(next);
    expect(last.jobs.map((entry: JobRecord) => entry.jobId)).toEqual(["c", "d"]);
    expect(last.nextCursor).toBeUndefined();
    expect(await job(next, { ...context, sessionId: "native:other" })).toEqual({ jobs: [] });
  });

  it("starts a job from bash, then lists, reads, and stops it with job", async () => {
    const started = await bash({
      command: "echo ready; sleep 60",
      background: "service",
      label: "dev server",
    });
    expect(started).toMatchObject({
      exitCode: null,
      job: { label: "dev server", mode: "service" },
    });
    const { jobId } = started["job"];
    expect(started["job"].status).toBe("running");
    expect(started["stdout"]).toContain(jobId);

    const listed = await job({ action: "list" });
    expect(listed["jobs"].map((entry: { jobId: string }) => entry.jobId)).toEqual([jobId]);

    await untilLogContains(jobId, "ready");
    const read = await job({ action: "read", jobId });
    expect(read["output"]).toBe("ready\n");

    const stopped = await job({ action: "stop", jobId });
    expect(stopped["job"].status).toBe("stopped");
  });

  it("labels a job with its command when no label is given", async () => {
    const started = await bash({ command: "sleep 60\necho later", background: "await" });
    expect(started["job"].label).toBe("sleep 60");
    await job({ action: "stop", jobId: started["job"].jobId });
  });

  it("returns a blocked Bash result for a command the guardrails refuse", async () => {
    const blocked = await bash({ command: "rm -rf /", background: "await" });
    expect(blocked).toMatchObject({ exitCode: -1, executionError: { type: "blocked" } });
    expect(blocked["job"]).toBeUndefined();
    expect(store.listActive().match({ ok: (values) => values.length, err: () => -1 })).toBe(0);
  });

  it("redacts secrets from a blocked command's segment", async () => {
    const token = `ghp_${"a".repeat(36)}`;
    const blocked = await bash({ command: `GH_TOKEN=${token} rm -rf /`, background: "await" });
    expect(blocked["executionError"]).toMatchObject({ type: "blocked" });
    expect(JSON.stringify(blocked)).not.toContain(token);
  });

  it("refuses SSH targets", async () => {
    await expect(
      bash({ command: "true", background: "await", cwd: "example-host:/srv/app" }),
    ).rejects.toThrow("SSH");
  });

  it("refuses a mode the session does not offer", async () => {
    await expect(
      bash({ command: "true", background: "service" }, { modes: ["await"] }),
    ).rejects.toThrow("service is unavailable");
  });

  it("offers only the session's modes in its input schema", () => {
    const awaitOnly = bashBackgroundInputSchema(["await"]);
    expect(awaitOnly.safeParse({ command: "true", background: "await" }).success).toBe(true);
    expect(awaitOnly.safeParse({ command: "true", background: "service" }).success).toBe(false);
  });

  it("runs a restricted session's job in restricted Bash", async () => {
    const restricted = { ...context, safetyMode: "restricted" };
    const started = await bash(
      { command: "printf sandboxed > out.txt; echo $PWD; cat out.txt", background: "await" },
      { context: restricted, modes: ["await"] },
    );
    const ended = await untilEnded(started["job"].jobId);
    expect(ended).toMatchObject({ status: "exited", exitCode: 0, pid: null });
    const read = await job({ action: "read", jobId: ended.jobId });
    expect(read["output"]).toBe("/workspace\nsandboxed");
    expect(existsSync(path.join(workspace, "out.txt"))).toBe(false);
  });

  it("refuses a request from an unsupported surface", async () => {
    await expect(job({ action: "list" }, { ...context, requestClient: "slack" })).rejects.toThrow(
      "supported surface",
    );
  });

  it("keeps a plain bash call in the foreground", async () => {
    const result = await bash({ command: "echo now" });
    expect(result).toMatchObject({ stdout: "now\n", exitCode: 0 });
    expect(result["job"]).toBeUndefined();
  });

  it("formats its arguments for display", () => {
    expect(formatJobToolArgs({ action: "read", jobId: "job_1" })).toBe("read job_1");
    expect(formatJobToolArgs({ action: "list" })).toBe("list");
    expect(formatJobToolArgs({ action: "start", label: "build" })).toBe("job");
  });

  describe("a slow foreground command", () => {
    const waitForGate = "until [ -e gate ]; do sleep 0.02; done";
    const openGate = () => writeFileSync(path.join(workspace, "gate"), "");
    const jobLog = (jobId: string) => readFileSync(path.join(dir, "logs", `${jobId}.log`), "utf8");

    it("becomes an await job of the same process", async () => {
      const slow = await bash(
        { command: `echo $$; ${waitForGate}; echo late >&2; exit 3`, timeoutMs: 600_000 },
        { detachAfterMs: 20 },
      );
      expect(slow).toMatchObject({ exitCode: null, job: { mode: "await", status: "running" } });
      expect(slow["executionError"]).toBeUndefined();
      const { jobId } = slow["job"];
      expect(slow["stderr"]).toContain(jobId);
      expect(jobs.hasActiveAwait(context.requestId)).toBe(true);

      openGate();
      const ended = await untilEnded(jobId);
      expect(ended).toMatchObject({ status: "exited", exitCode: 3, delivery: "pending" });
      expect(ended.deadlineAt - ended.createdAt).toBe(600_000);
      expect(jobLog(jobId)).toBe(`${ended.pid}\nlate\n`);
    });

    it("keeps all output in order when much of it came before the move", async () => {
      const slow = await bash(
        { command: `seq 1 400000; ${waitForGate}; seq 400001 400010` },
        { detachAfterMs: 20 },
      );
      openGate();
      const { jobId } = slow["job"];
      await untilEnded(jobId);
      const lines = jobLog(jobId).trimEnd().split("\n");
      expect(lines).toHaveLength(400_010);
      expect(lines.every((line, index) => line === String(index + 1))).toBe(true);
    });

    it("survives an abort of the tool call after the move, and stops with its request", async () => {
      const controller = new AbortController();
      const slow = await bash(
        { command: "sleep 60" },
        { detachAfterMs: 20, abortSignal: controller.signal },
      );
      const { jobId } = slow["job"];
      controller.abort();
      const read = await job({ action: "read", jobId });
      expect(read["job"].status).toBe("running");

      await jobs.stopAwaitJobs(context.requestId, "user_stop");
      expect(await untilEnded(jobId)).toMatchObject({ status: "stopped", stopReason: "user_stop" });
    });

    it("stays in the foreground when no more jobs can run", async () => {
      const running = await Promise.all(
        Array.from({ length: JOB_LIMITS.maxRunningPerSession }, () =>
          bash({ command: "sleep 60", background: "service" }),
        ),
      );
      const refused = Promise.withResolvers<void>();
      const reserve = store.reserve.bind(store);
      using _reserve = spyOn(store, "reserve").mockImplementation((input) => {
        const reserved = reserve(input);
        refused.resolve();
        return reserved;
      });
      using timers = spyOn(globalThis, "setTimeout");
      const slow = bash({ command: `( ${waitForGate}; echo done ) & exit 0` });
      await refused.promise;
      openGate();
      expect(await slow).toMatchObject({ exitCode: 0, stdout: "done\n" });
      expect(timers.mock.calls.map(([, delay]) => delay)).not.toContain(3 * 60_000);
      await Promise.all(
        running.map((started) => job({ action: "stop", jobId: started["job"].jobId })),
      );
    });

    it("hands over a child that keeps writing after the shell exits", async () => {
      const moved = await bash({
        command: `( ${waitForGate}; echo late >&2 ) & echo early; exit 3`,
      });
      expect(moved).toMatchObject({ exitCode: null, job: { mode: "await", status: "running" } });
      const { jobId } = moved["job"];
      openGate();
      expect(await untilEnded(jobId)).toMatchObject({
        exitCode: 3,
        outputTruncated: false,
        delivery: "pending",
      });
      expect(jobLog(jobId)).toBe("early\nlate\n");
    });

    it("stops a handed-off command even when a separate session holds the pipes", async () => {
      const moved = await bash(
        {
          command: `setsid sh -c 'echo $$ > daemon; exec sleep 60' & until [ -s daemon ]; do sleep 0.02; done; echo ready; ${waitForGate}`,
        },
        { detachAfterMs: 20 },
      );
      const { jobId } = moved["job"];
      openGate();
      await untilLogContains(jobId, "ready");
      try {
        await job({ action: "stop", jobId });
        expect(await untilEnded(jobId)).toMatchObject({ status: "stopped", outputTruncated: true });
        expect(jobLog(jobId)).toContain("output may be missing");
      } finally {
        process.kill(Number(readFileSync(path.join(workspace, "daemon"), "utf8")), "SIGKILL");
      }
    });

    it("keeps one owner when the store fails during the move", async () => {
      const refused = Promise.withResolvers<void>();
      using _get = spyOn(store, "get").mockImplementation(() => {
        refused.resolve();
        return Result.err(new JobStoreFailed({ code: "SQLITE_BUSY", message: "busy" }));
      });
      const slow = bash({ command: `${waitForGate}; echo done` }, { detachAfterMs: 20 });
      await refused.promise;
      openGate();
      expect(await slow).toMatchObject({ exitCode: 0, stdout: "done\n" });
      expect(jobs.hasPendingEvents(context.sessionId)).toBe(false);
      expect(jobs.hasActiveAwait(context.requestId)).toBe(false);
      expect(readdirSync(path.join(dir, "logs"))).toEqual([]);
    });

    it("leaves no log when it ends in time", async () => {
      const result = await bash({ command: "seq 1 400000" });
      expect(result).toMatchObject({ exitCode: 0 });
      expect(readdirSync(path.join(dir, "logs"))).toEqual([]);
    });
  });
});
