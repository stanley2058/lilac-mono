import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { env } from "@stanley2058/lilac-utils";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { executeBash, type BashToolInput, type BashToolOutput } from "../../src/bash-impl";
import { bashToolWithCwd } from "../../src/bash";
import { projectJob } from "../../src/job";
import type { JobRecord } from "../../src/jobs/job-domain";
import { JobService } from "../../src/jobs/job-service";
import { SqliteJobStore } from "../../src/jobs/job-store";
import { deleteRequestedSecrets, saveRequestedSecrets } from "../../src/requested-secrets";
import { TEST_TIMEOUT_MS, isAlive, useRemoteRunnerHosts } from "./remote-runner-hosts";

const hosts = useRemoteRunnerHosts("bash");
const context = {
  requestId: "request",
  requestDeliveryId: "delivery",
  sessionId: "native:thread",
  requestClient: "native",
  currentTurnUserId: "user",
};

/** The supervisor's parent is the runner, which the fake `ssh` turned into. */
const PRINT_RUNNER = "ps -o ppid= -p $PPID";

function run(host: string, input: Omit<BashToolInput, "cwd"> & { readonly cwd?: string }) {
  return executeBash(
    { ...input, cwd: `${host}:${input.cwd ?? "~"}` },
    {
      context,
      toolCallId: "call",
      controlCapability: "capability-value",
      environmentProvider: async () => ({ GITHUB_TOKEN: "provided-token-value" }),
    },
  );
}

function untilExists(file: string): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const watcher = watch(path.dirname(file), () => existsSync(file) && resolve());
  if (existsSync(file)) resolve();
  return promise.finally(() => watcher.close());
}

/** The supervisor of a command removes its files a moment after it has reported the end. */
function untilGone(file: string): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const watcher = watch(path.dirname(file), () => !existsSync(file) && resolve());
  if (!existsSync(file)) resolve();
  return promise.finally(() => watcher.close());
}

describe("bash on an SSH host", () => {
  it(
    "says which call runs the command and keeps Core's credentials",
    async () => {
      const host = hosts.freshHost();
      const result = await run(host, { command: "env | grep -E '^(LILAC_|GITHUB_TOKEN)' | sort" });
      expect(result).toMatchObject({ exitCode: 0, stderr: "" });
      const lines = result.stdout.trim().split("\n");
      expect(lines).toContain("LILAC_REQUEST_ID=request");
      expect(lines).toContain("LILAC_TOOL_CALL_ID=call");
      expect(result.stdout).not.toContain("LILAC_CONTROL_CAPABILITY");
      expect(result.stdout).not.toContain("GITHUB_TOKEN");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "refuses to remove .git, which Core cannot see, and lets other removals through",
    async () => {
      const host = hosts.freshHost();
      const made = await run(host, { command: "mkdir -p project/.git project/build" });
      expect(made.exitCode).toBe(0);
      const cwd = "~/project";
      expect(await run(host, { command: "rmdir .git", cwd })).toMatchObject({
        executionError: { type: "blocked", code: "protected_git_metadata" },
      });
      const cleaned = await run(host, { command: "rm -rf build && ls -A", cwd });
      expect(cleaned).toMatchObject({ exitCode: 0, stdout: ".git\n" });
      const fromHome = "mkdir ~/project/build && cd ~/project && rm -rf build && ls -A";
      expect(await run(host, { command: fromHome })).toMatchObject({
        exitCode: 0,
        stdout: ".git\n",
      });
      // The user on the host can have the same home path as Core. This directory does not exist.
      const absolute = await run(host, {
        command: "cd ~/lilac-absent && rm -rf build",
        cwd: path.join(process.env.HOME ?? homedir(), "lilac-absent"),
      });
      expect(absolute.executionError?.type).not.toBe("blocked");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "gives the command a copy of the secret file that it names, and hides the value",
    async () => {
      const host = hosts.freshHost();
      const files = (
        await saveRequestedSecrets(env.dataDir, [
          { name: "password", value: "hunter2-hunter2", secret: true },
        ])
      ).unwrap();
      const file = files["password"]!;
      const result = await run(host, {
        command: `cat ${file}; echo; wc -c < ${file}; echo ${file}`,
      }).finally(() => deleteRequestedSecrets([file]));
      expect(result.exitCode).toBe(0);
      const [shown, size, copy] = result.stdout.split("\n");
      expect(shown).not.toContain("hunter2");
      expect(Number(size)).toBe("hunter2-hunter2".length);
      expect(copy).not.toBe(file);
      await untilGone(copy!);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "reports a missing cwd as such",
    async () => {
      const host = hosts.freshHost();
      const result = await run(host, { command: "true", cwd: "/definitely/missing" });
      expect(result).toMatchObject({
        exitCode: -1,
        executionError: {
          type: "exception",
          code: "spawn_cwd_missing",
          errno: "ENOENT",
          cwd: "/definitely/missing",
          message: `Remote cwd on ${host} does not exist or is not a directory: /definitely/missing`,
        },
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "reports a lost connection, stops the command, and runs it only once",
    async () => {
      const host = hosts.freshHost();
      const runs = path.join(hosts.tempDir, `${host}.runs`);
      const gate = path.join(hosts.tempDir, `${host}.gate`);
      const running = run(host, {
        command: `echo $$ >> ${runs}; echo before; until [ -e ${gate} ]; do sleep 0.02; done; kill -KILL $(${PRINT_RUNNER}); exec sleep 300`,
      });
      await untilExists(runs);
      // The same connection answers this one later, so Core knows by then that the first has started.
      expect(await run(host, { command: "true" })).toMatchObject({ exitCode: 0 });
      writeFileSync(gate, "");
      const result = await running;
      expect(result).toMatchObject({
        exitCode: -1,
        executionError: {
          type: "exception",
          code: "connection_lost",
          message: `The connection to ${host} was lost while the command ran. The command may have partly run. Its host stops what is unfinished. Check the state before you run it again.`,
        },
        truncation: { completeOutputRetained: false },
      });
      const pids = readFileSync(runs, "utf8").trim().split("\n");
      expect(pids).toHaveLength(1);
      const next = await run(host, { command: "echo after" });
      expect(next).toMatchObject({ stdout: "after\n", exitCode: 0 });
      expect(isAlive(Number(pids[0]))).toBeFalse();
    },
    TEST_TIMEOUT_MS,
  );
});

describe("jobs on an SSH host", () => {
  let dir: string;
  let store: SqliteJobStore;
  let jobs: JobService;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "lilac-remote-jobs-"));
    store = new SqliteJobStore({ dbPath: path.join(dir, "jobs.db") });
    jobs = new JobService({ store, logDir: path.join(dir, "logs") });
  });

  afterEach(async () => {
    await jobs.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function bash(host: string, input: object, detachAfterMs?: number): Promise<BashToolOutput> {
    const { bash: tool } = bashToolWithCwd(`${host}:~`, {
      environmentProvider: async () => ({}),
      background: {
        service: jobs,
        modes: ["await", "service"],
        runProfile: "primary",
        ...(detachAfterMs === undefined ? {} : { detachAfterMs }),
      },
    });
    return tool.execute!(
      input as never,
      { toolCallId: crypto.randomUUID(), messages: [], context } as never,
    ) as Promise<BashToolOutput>;
  }

  function untilEnded(jobId: string): Promise<JobRecord> {
    return new Promise((resolve) => {
      const check = () => {
        const job = store.get(jobId).unwrap();
        if (!job?.endedAt) return;
        unsubscribe();
        resolve(job);
      };
      const unsubscribe = jobs.subscribe(check);
      check();
    });
  }

  const logOf = (jobId: string) => readFileSync(path.join(dir, "logs", `${jobId}.log`), "utf8");

  it(
    "runs a background command there and records no local process",
    async () => {
      const host = hosts.freshHost();
      const started = await bash(host, {
        command: "echo $HOME; exit 3",
        background: "await",
      });
      const { jobId, cwd } = started.job!;
      expect(cwd).toBe(`${host}:~`);
      const ended = await untilEnded(jobId);
      expect(ended).toMatchObject({
        status: "exited",
        exitCode: 3,
        pid: null,
        processStartTicks: null,
      });
      expect(logOf(jobId)).toBe(`${path.join(hosts.remoteHome, host)}\n`);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "moves a slow command to a job, which stops on request",
    async () => {
      const host = hosts.freshHost();
      const pidFile = path.join(hosts.tempDir, `${host}.pid`);
      await bash(host, { command: "true" });
      const slow = await bash(
        host,
        { command: `echo $$ > ${pidFile}; echo early; sleep 300` },
        500,
      );
      expect(slow).toMatchObject({ exitCode: null, stdout: "early\n", job: { status: "running" } });
      const stopped = (await jobs.stop(context.sessionId, slow.job!.jobId)).unwrap();
      expect(stopped).toMatchObject({ status: "stopped", stopReason: "job_stop" });
      expect(isAlive(Number(readFileSync(pidFile, "utf8")))).toBeFalse();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "reports a job lost when the connection drops",
    async () => {
      const host = hosts.freshHost();
      const gate = path.join(hosts.tempDir, `${host}.gate`);
      const started = await bash(host, {
        command: `echo before; until [ -e ${gate} ]; do sleep 0.02; done; kill -KILL $(${PRINT_RUNNER}); exec sleep 300`,
        background: "service",
      });
      writeFileSync(gate, "");
      const ended = await untilEnded(started.job!.jobId);
      expect(ended).toMatchObject({
        status: "lost",
        stopReason: "connection_lost",
        exitCode: null,
        delivery: "pending",
        outputTruncated: true,
      });
      expect(projectJob(ended).outcome).toBe(
        "was lost because its host disconnected or did not confirm that the command ended, and may have partly run",
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "stops a job whose host has not answered yet",
    async () => {
      const host = hosts.freshHost();
      writeFileSync(path.join(hosts.tempDir, `${host}.wedged`), "");
      const holder = path.join(hosts.tempDir, `${host}.holder`);
      const starting = bash(host, { command: "true", background: "service" });
      await untilExists(holder);
      try {
        await jobs.stopSession(context.sessionId, "thread_settled");
        expect((await starting).job).toMatchObject({
          status: "stopped",
          stopReason: "thread_settled",
        });
      } finally {
        process.kill(Number(readFileSync(holder, "utf8")), "SIGKILL");
      }
    },
    TEST_TIMEOUT_MS,
  );
});
