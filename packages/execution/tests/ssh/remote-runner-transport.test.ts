import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "bun:test";

import { sshExecBash } from "../../src/ssh/ssh-exec";
import { resetSshRunner, sshRunner } from "../../src/ssh/ssh-runner";
import {
  runUntilReady,
  TEST_TIMEOUT_MS,
  useRemoteRunnerHosts,
  writeExecutable,
} from "./remote-runner-hosts";

const hosts = useRemoteRunnerHosts("runner");

describe("remote runner transport", () => {
  it(
    "deploys the runner once per host and runs commands through one session",
    async () => {
      const host = hosts.freshHost();
      const [first, second] = await Promise.all([
        sshExecBash({ host, cmd: "echo one", maxOutputChars: 1000, timeoutMs: 20_000 }),
        sshExecBash({ host, cmd: "echo two >&2; exit 4", maxOutputChars: 1000, timeoutMs: 20_000 }),
      ]);
      expect(first).toMatchObject({ stdout: "one\n", stderr: "", exitCode: 0 });
      expect(second).toMatchObject({ stdout: "", stderr: "two\n", exitCode: 4 });

      const recorded = await hosts.calls(host);
      expect(recorded.filter((call) => call.includes("lilac-probe"))).toHaveLength(1);
      expect(recorded.filter((call) => call.includes("lilac-upload"))).toHaveLength(1);
      expect(recorded.filter((call) => call.includes('exec "$0" serve'))).toHaveLength(1);
      const installed = await readdir(
        path.join(hosts.remoteHome, host, ".cache/lilac/remote-runner"),
      );
      expect(installed).toHaveLength(1);
      expect(installed[0]).toMatch(/^[0-9a-f]{64}$/);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "names a missing cwd and expands the home directory",
    async () => {
      const host = hosts.freshHost();
      const missing = await sshExecBash({
        host,
        cmd: "true",
        cwd: "/definitely/missing",
        maxOutputChars: 1000,
        timeoutMs: 20_000,
      });
      expect(missing).toMatchObject({
        exitCode: -1,
        errors: {
          start: `Remote cwd on ${host} does not exist or is not a directory: /definitely/missing`,
        },
      });
      const home = await sshExecBash({ host, cmd: "pwd", cwd: "~", maxOutputChars: 1000 });
      expect(home.stdout.trim()).toBe(path.join(hosts.remoteHome, host));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "redeploys once when the cached runner disappears",
    async () => {
      const host = hosts.freshHost();
      expect((await sshExecBash({ host, cmd: "echo a", maxOutputChars: 100 })).stdout).toBe("a\n");
      await rm(path.join(hosts.remoteHome, host, ".cache/lilac/remote-runner"), {
        recursive: true,
        force: true,
      });
      // The open session does not need the file.
      expect((await sshExecBash({ host, cmd: "echo s", maxOutputChars: 100 })).stdout).toBe("s\n");
      await sshRunner(host).close();
      expect((await sshExecBash({ host, cmd: "echo b", maxOutputChars: 100 })).stdout).toBe("b\n");
      expect(
        (await hosts.calls(host)).filter((call) => call.includes("lilac-upload")),
      ).toHaveLength(2);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "connects again when the SSH config changes, and lets running commands finish",
    async () => {
      const host = hosts.freshHost();
      const configPath = process.env.LILAC_SSH_CONFIG_PATH!;
      const release = path.join(hosts.tempDir, `${host}.release`);
      const running = await runUntilReady({
        host,
        cmd: `echo ready; until [ -e ${release} ]; do sleep 0.02; done; echo finished`,
        onReady: async () => {
          await appendFile(configPath, "Host another\n");
          const later = await sshExecBash({ host, cmd: "echo later", maxOutputChars: 100 });
          expect(later.stdout).toBe("later\n");
          await writeFile(release, "");
        },
      });
      expect(running).toMatchObject({ stdout: "ready\nfinished\n", exitCode: 0 });
      const recorded = await hosts.calls(host);
      expect(recorded.filter((call) => call.includes("lilac-probe"))).toHaveLength(2);
      expect(recorded.filter((call) => call.includes('exec "$0" serve'))).toHaveLength(2);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "says why it cannot run commands on a host",
    async () => {
      const full = hosts.freshHost();
      await mkdir(path.join(hosts.remoteHome, full), { recursive: true });
      await writeFile(path.join(hosts.remoteHome, full, ".cache"), "not a directory");
      const unsupported = hosts.freshHost();
      await writeFile(path.join(hosts.tempDir, `${unsupported}.plan9`), "");
      for (const [host, reason] of [
        [full, "the runner could not be installed or started"],
        [unsupported, "its platform is Plan9 x86_64, and only Linux and macOS"],
      ] as const) {
        const result = await sshExecBash({ host, cmd: "echo ran", maxOutputChars: 100 });
        expect(result).toMatchObject({ stdout: "", exitCode: -1 });
        expect(result.errors?.start).toStartWith(
          `Commands and file tools cannot run on ${host}: ${reason}`,
        );
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "removes versions that nobody used for a month, and nothing else",
    async () => {
      const host = hosts.freshHost();
      const cacheDir = path.join(hosts.remoteHome, host, ".cache/lilac/remote-runner");
      const [unused, used] = ["a".repeat(64), "b".repeat(64)];
      const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      const notes = "n".repeat(64);
      for (const name of [unused, used, notes]) {
        await mkdir(path.join(cacheDir, name), { recursive: true });
        if (name !== used) await utimes(path.join(cacheDir, name), longAgo, longAgo);
      }
      expect((await sshExecBash({ host, cmd: "true", maxOutputChars: 100 })).exitCode).toBe(0);
      const kept = await readdir(cacheDir);
      expect(kept).toHaveLength(3);
      expect(kept).toContain(used);
      expect(kept).toContain(notes);

      // Each new session counts as a use.
      const current = path.join(
        cacheDir,
        kept.find((name) => name !== used && name !== notes)!,
      );
      await utimes(current, longAgo, longAgo);
      await sshRunner(host).close();
      expect((await sshExecBash({ host, cmd: "true", maxOutputChars: 100 })).exitCode).toBe(0);
      expect((await stat(current)).mtimeMs).toBeGreaterThan(longAgo.getTime() + 1_000);

      // A host that already has the current version is cleaned up too.
      await utimes(path.join(cacheDir, used), longAgo, longAgo);
      await resetSshRunner(host);
      expect((await sshExecBash({ host, cmd: "true", maxOutputChars: 100 })).exitCode).toBe(0);
      expect(await readdir(cacheDir)).not.toContain(used);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "runs a command once even when it prints the missing-runner marker",
    async () => {
      const host = hosts.freshHost();
      const counter = path.join(hosts.tempDir, `${host}.counter`);
      const result = await sshExecBash({
        host,
        cmd: `echo ran >> ${counter}; echo lilac-remote-runner-missing >&2; exit 127`,
        maxOutputChars: 1000,
      });
      expect(result.exitCode).toBe(127);
      expect(await readFile(counter, "utf8")).toBe("ran\n");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "replaces a cached runner that cannot execute",
    async () => {
      const host = hosts.freshHost();
      expect((await sshExecBash({ host, cmd: "echo a", maxOutputChars: 100 })).stdout).toBe("a\n");
      const cacheDir = path.join(hosts.remoteHome, host, ".cache/lilac/remote-runner");
      const [hash] = await readdir(cacheDir);
      const binary = path.join(cacheDir, hash!, "lilac-remote");
      // The open session still runs the file, so replace it instead of writing to it.
      await rm(binary);
      await writeExecutable(binary, "#!/bin/sh\nexit 1\n");
      await resetSshRunner(host);
      expect((await sshExecBash({ host, cmd: "echo b", maxOutputChars: 100 })).stdout).toBe("b\n");
      expect(
        (await hosts.calls(host)).filter((call) => call.includes("lilac-upload")),
      ).toHaveLength(2);
    },
    TEST_TIMEOUT_MS,
  );
});
