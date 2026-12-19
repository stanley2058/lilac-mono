import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "bun:test";

import { runSshCommand } from "../../src/ssh/ssh-command";
import {
  TEST_TIMEOUT_MS,
  isAlive,
  runUntilReady,
  useRemoteRunnerHosts,
  useShortGracePeriods,
} from "./remote-runner-hosts";

const hosts = useRemoteRunnerHosts("drain");
const requestedDelays = useShortGracePeriods();

/** Delays requested after the last timer with this delay, including that timer. */
function delaysFrom(delayMs: number): number[] {
  return requestedDelays.slice(requestedDelays.lastIndexOf(delayMs));
}

describe("remote runner output held open after termination", () => {
  it(
    "settles a cancelled call whose connection keeps its output open",
    async () => {
      const host = hosts.freshHost();
      await writeFile(path.join(hosts.tempDir, `${host}.wedged`), "");
      const started = Date.now();
      try {
        const result = await runUntilReady({ host, cmd: "true", abortAfterReady: true });
        expect(result.aborted).toBeTrue();
        expect(result.stdout).toBe("started\n");
        expect(Date.now() - started).toBeLessThan(15_000);
        // Five seconds for the remote side to finish, then two until SIGKILL and two to drain output.
        expect(delaysFrom(5_000)).toEqual([5_000, 2_000, 2_000]);
      } finally {
        const holder = Number(
          (await readFile(path.join(hosts.tempDir, `${host}.holder`), "utf8")).trim(),
        );
        if (holder > 0 && isAlive(holder)) process.kill(holder, "SIGKILL");
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "settles a deployment command whose output a detached process keeps open",
    async () => {
      const host = hosts.freshHost();
      await writeFile(path.join(hosts.tempDir, `${host}.holdall`), "");
      try {
        const outcome = await runSshCommand({
          host,
          remoteArgs: ["true"],
          stdin: new Blob([]),
          timeoutMs: 200,
        });
        expect(outcome.match({ ok: (value) => value.timedOut, err: () => false })).toBeTrue();
        // After the timeout, two seconds until SIGKILL and two to drain output.
        expect(delaysFrom(200)).toEqual([200, 2_000, 2_000]);
      } finally {
        const holder = Number(
          (await readFile(path.join(hosts.tempDir, `${host}.holder`), "utf8")).trim(),
        );
        if (holder > 0 && isAlive(holder)) process.kill(holder, "SIGKILL");
      }
    },
    TEST_TIMEOUT_MS,
  );
});
