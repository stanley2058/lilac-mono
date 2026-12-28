import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { z } from "zod";
import type { Tool } from "ai";

import { resetSshRunner } from "../../../../packages/execution/src/ssh/ssh-runner";
import { sshExecBash } from "@stanley2058/lilac-execution/ssh/ssh-exec";
import { remoteReadTextFile } from "@stanley2058/lilac-execution/fs/remote-fs";
import { SSH } from "../../src/tool-server/tools/ssh";
import { fsTool } from "@stanley2058/lilac-execution/fs/fs";
import { remoteApplyPatch } from "../../../../packages/execution/src/apply-patch/remote-apply-patch";
import { resolveExecuteResult } from "../../../../packages/execution/tests/resolve-execute-result";

const PROBE_HOST_COMMANDS =
  "base64 bash cat chmod curl git gzip jq kill make mkdir mktemp mv rg rm sh sleep tar timeout uname whoami".split(
    " ",
  );

describe("ssh exec transport", () => {
  let tempDir = "";
  let binDir = "";
  let sshPath = "";
  let previousPath: string | undefined;
  let previousSshConfigPath: string | undefined;
  let previousRemoteRunnerCommand: string | undefined;
  let previousRemoteRunnerPackage: string | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "lilac-ssh-exec-"));

    binDir = path.join(tempDir, "bin");
    await mkdir(binDir, { recursive: true });

    sshPath = path.join(binDir, "ssh");
    await writeFile(
      sshPath,
      `#!/usr/bin/env bash
set -euo pipefail

while [ "$#" -gt 0 ]; do
  if [ "$1" = "-T" ]; then
    shift
    continue
  fi

  if [ "$1" = "-o" ]; then
    shift 2
    continue
  fi

  shift
  break
done

# Like sshd, hand the remote command words to a shell.
exec sh -c "$*"
`,
      "utf8",
    );
    await chmod(sshPath, 0o755);

    const sshConfigPath = path.join(tempDir, "ssh-config");
    await writeFile(sshConfigPath, "Host fakehost\n  HostName 127.0.0.1\n  User tester\n", "utf8");

    previousPath = process.env.PATH;
    previousSshConfigPath = process.env.LILAC_SSH_CONFIG_PATH;
    previousRemoteRunnerCommand = process.env.LILAC_REMOTE_FS_RUNNER_COMMAND;
    previousRemoteRunnerPackage = process.env.LILAC_REMOTE_FS_RUNNER_PACKAGE;
    process.env.PATH = `${binDir}:${previousPath ?? ""}`;
    process.env.LILAC_SSH_CONFIG_PATH = sshConfigPath;
    delete process.env.LILAC_REMOTE_FS_RUNNER_COMMAND;
    delete process.env.LILAC_REMOTE_FS_RUNNER_PACKAGE;
  });

  afterEach(async () => {
    // The connection outlives this file; its runner lives in the temp dir removed below.
    await resetSshRunner("fakehost");
    process.env.PATH = previousPath;

    if (previousSshConfigPath === undefined) {
      delete process.env.LILAC_SSH_CONFIG_PATH;
    } else {
      process.env.LILAC_SSH_CONFIG_PATH = previousSshConfigPath;
    }
    if (previousRemoteRunnerCommand === undefined) {
      delete process.env.LILAC_REMOTE_FS_RUNNER_COMMAND;
    } else {
      process.env.LILAC_REMOTE_FS_RUNNER_COMMAND = previousRemoteRunnerCommand;
    }
    if (previousRemoteRunnerPackage === undefined) {
      delete process.env.LILAC_REMOTE_FS_RUNNER_PACKAGE;
    } else {
      process.env.LILAC_REMOTE_FS_RUNNER_PACKAGE = previousRemoteRunnerPackage;
    }

    await rm(tempDir, { recursive: true, force: true });
  });

  async function executeTool(
    toolValue: Tool,
    input: unknown,
    toolCallId: string,
    abortSignal?: AbortSignal,
  ) {
    if (!toolValue.execute) throw new Error("tool has no execute function");
    return await resolveExecuteResult(
      toolValue.execute(input, { toolCallId, messages: [], abortSignal, context: {} }),
    );
  }

  it("reports the Go version and keeps cwd failures in the capability report", async () => {
    // The host has common commands but no language runtimes: the probe asks each tool for its version,
    // and npm, pip and java alone take most of a second.
    const hostBin = path.join(tempDir, "host-bin");
    await mkdir(hostBin);
    for (const command of PROBE_HOST_COMMANDS) {
      const installed = Bun.which(command);
      if (installed) await symlink(installed, path.join(hostBin, command));
    }
    await writeFile(
      path.join(hostBin, "go"),
      '#!/bin/sh\n[ "$1" = version ] && echo "go version go1.27.3 linux/amd64" || echo "flag provided but not defined: $1"\n',
      { mode: 0o755 },
    );
    process.env.PATH = `${binDir}:${hostBin}`;
    const ssh = new SSH();
    for (const cwd of [tempDir, path.join(tempDir, "missing")]) {
      const result = await ssh.call("ssh.probe", { host: "fakehost", cwd, timeoutMs: 30000 });
      expect(result).toMatchObject({
        status: "ok",
        value: {
          ok: true,
          probe: {
            cwd: { attempted: cwd, used: cwd === tempDir ? tempDir : "" },
            tools: { go: { version: "go version go1.27.3 linux/amd64" } },
          },
        },
      });
    }
  }, 60000);

  it("keeps oversized media codes compatible for local and remote reads", async () => {
    await writeFile(path.join(tempDir, "oversized.png"), Buffer.alloc(32));
    const tools = fsTool(tempDir, {
      maxInlineMediaBytesPerPart: 16,
      readFileDirectImageSupported: true,
    });
    for (const cwd of [tempDir, `fakehost:${tempDir}`]) {
      const result = await executeTool(tools.read, { path: "oversized.png", cwd }, "oversized");
      expect(result).toMatchObject({ success: false, error: { code: "UNKNOWN" } });
      expect(JSON.stringify(result)).toContain("16");
    }
  });

  it("runs large remote commands without passing them as a bash argument", async () => {
    const padding = "x".repeat(200_000);

    const result = await sshExecBash({
      host: "fakehost",
      cmd: `printf ok\n# ${padding}\n`,
      cwd: "~",
      timeoutMs: 5_000,
      maxOutputChars: 10_000,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("ok");
  });

  it("does not spawn SSH for a pre-aborted transport signal", async () => {
    const spawnMarkerPath = path.join(tempDir, "ssh-spawned");
    await writeFile(
      sshPath,
      `#!/usr/bin/env bash
printf 'spawned\\n' > ${JSON.stringify(spawnMarkerPath)}
exit 0
`,
      "utf8",
    );
    const controller = new AbortController();
    controller.abort(new DOMException("owned cancellation", "AbortError"));

    const result = await sshExecBash({
      host: "fakehost",
      cmd: "exit 0",
      signal: controller.signal,
      maxOutputChars: 10_000,
    });

    expect(result.aborted).toBeTrue();
    expect(result.exitCode).toBe(-1);
    await expect(stat(spawnMarkerPath)).rejects.toThrow();
  });

  it("propagates the public read abort signal to remote execution", async () => {
    const controller = new AbortController();
    controller.abort();
    const tools = fsTool(tempDir);

    const output = z
      .object({
        success: z.literal(false),
        error: z.object({ code: z.literal("UNKNOWN"), message: z.string() }),
      })
      .parse(
        await executeTool(
          tools.read,
          { path: "missing.ts", cwd: `fakehost:${tempDir}` },
          "remote-read-cancelled",
          controller.signal,
        ),
      );

    expect(output.error.message).toBe("The operation was aborted");
  });

  it("preserves empty positional parameters for remote commands", async () => {
    const result = await sshExecBash({
      host: "fakehost",
      cmd: 'printf "%s" "${1:-missing}"',
      cwd: "~",
      timeoutMs: 5_000,
      maxOutputChars: 10_000,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("missing");
  });

  it("reports a missing remote file as a failed read", async () => {
    const result = await remoteReadTextFile({
      host: "fakehost",
      cwd: tempDir,
      input: { path: "missing.ts" },
      denyPaths: [],
    });

    expect(result).toMatchObject({ success: false, error: { code: "NOT_FOUND" } });
  });

  it("maps SSH transport Err values to existing Core tool failure shapes", async () => {
    await writeFile(sshPath, "#!/usr/bin/env bash\nexit 23\n", "utf8");
    await chmod(sshPath, 0o755);
    const tools = fsTool(tempDir);

    const readOutput = z
      .object({
        success: z.literal(false),
        resolvedPath: z.string(),
        error: z.object({ code: z.literal("UNKNOWN"), message: z.string() }),
      })
      .parse(
        await executeTool(
          tools.read,
          { path: "missing.ts", cwd: `fakehost:${tempDir}` },
          "remote-read-transport",
        ),
      );
    const patchOutput = await remoteApplyPatch({
      host: "fakehost",
      cwd: tempDir,
      patchText: "*** Begin Patch\n*** Add File: added.txt\n+added\n*** End Patch",
    });

    // Depending on what is cached for the host, the failure surfaces before or after path resolution.
    expect(readOutput.resolvedPath).toMatch(/^ssh:\/\/fakehost\/(.*\/)?missing\.ts$/);
    expect(readOutput.error.message).toContain("code 23");
    expect(patchOutput.isErr() && patchOutput.error.message).toContain("code 23");
  });
});
