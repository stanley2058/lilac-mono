import { readFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it, jest } from "bun:test";

import {
  AWAIT_DETACHED,
  DETACHING_JOB,
  TEST_TIMEOUT_MS,
  isAlive,
  runUntilReady,
  useRemoteRunnerHosts,
} from "./remote-runner-hosts";

const hosts = useRemoteRunnerHosts("timeout");

afterEach(() => {
  jest.useRealTimers();
});

describe("remote runner timeouts", () => {
  it(
    "a timeout stops the remote job",
    async () => {
      const host = hosts.freshHost();
      const pidFile = path.join(hosts.tempDir, `${host}.pids`);
      const timeoutMs = 20_000;
      // The call times out as soon as the job is running. What remains is the native runner's own
      // two second grace before it kills a job that ignores SIGTERM.
      jest.useFakeTimers();
      const result = await runUntilReady({
        host,
        cmd: DETACHING_JOB(pidFile, AWAIT_DETACHED),
        timeoutMs,
        onReady: () => jest.advanceTimersByTime(timeoutMs),
      });
      expect(result.timedOut).toBeTrue();
      for (const pid of (await readFile(pidFile, "utf8")).trim().split("\n").map(Number)) {
        expect(isAlive(pid)).toBeFalse();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
