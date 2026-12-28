import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "bun:test";

import { runSshCommand } from "../../src/ssh/ssh-command";
import { sshExecBash } from "../../src/ssh/ssh-exec";
import { resetSshRunner } from "../../src/ssh/ssh-runner";
import {
  TEST_TIMEOUT_MS,
  isAlive,
  useRemoteRunnerHosts,
  useShortGracePeriods,
} from "./remote-runner-hosts";

const hosts = useRemoteRunnerHosts("drain");
const requestedDelays = useShortGracePeriods();

function delaysFrom(delayMs: number): number[] {
  return requestedDelays.slice(requestedDelays.lastIndexOf(delayMs));
}

async function killHolder(host: string): Promise<void> {
  const holder = Number(
    (await readFile(path.join(hosts.tempDir, `${host}.holder`), "utf8")).trim(),
  );
  if (holder > 0 && isAlive(holder)) process.kill(holder, "SIGKILL");
}

describe("remote runner output held open after termination", () => {
  it(
    "settles a call whose connection never starts a session",
    async () => {
      const host = hosts.freshHost();
      await writeFile(path.join(hosts.tempDir, `${host}.wedged`), "");
      try {
        const result = await sshExecBash({
          host,
          cmd: "true",
          timeoutMs: 1_000,
          maxOutputChars: 100,
        });
        expect(result).toMatchObject({ timedOut: true, exitCode: -1 });
        // Closing ends the client although a process outside its group keeps its output open.
        await resetSshRunner(host);
      } finally {
        await killHolder(host);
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
        await killHolder(host);
      }
    },
    TEST_TIMEOUT_MS,
  );
});
