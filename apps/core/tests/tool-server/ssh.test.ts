import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { resetSshRunner } from "../../../../packages/execution/src/ssh/ssh-runner";
import { parseSshHostsFromConfigText } from "@stanley2058/lilac-execution/ssh/ssh-config";
import { SSH } from "../../src/tool-server/tools/ssh";

// Connections last as long as the process. Later test files use this host name too.
afterEach(() => resetSshRunner("fakehost"));

/** Runs `script` in place of `ssh`. */
async function withFakeSsh<T>(script: string, run: () => Promise<T>): Promise<T> {
  const root = await mkdtemp(path.join(tmpdir(), "lilac-level2-ssh-"));
  const binDir = path.join(root, "bin");
  const configPath = path.join(root, "ssh-config");
  const previousPath = process.env.PATH;
  const previousConfigPath = process.env.LILAC_SSH_CONFIG_PATH;
  try {
    await mkdir(binDir);
    await writeFile(configPath, "Host fakehost\n  HostName localhost\n", "utf8");
    await writeFile(path.join(binDir, "ssh"), `#!/usr/bin/env bash\n${script}\n`, { mode: 0o755 });
    process.env.PATH = `${binDir}:${previousPath ?? ""}`;
    process.env.LILAC_SSH_CONFIG_PATH = configPath;
    return await run();
  } finally {
    process.env.PATH = previousPath;
    if (previousConfigPath === undefined) delete process.env.LILAC_SSH_CONFIG_PATH;
    else process.env.LILAC_SSH_CONFIG_PATH = previousConfigPath;
    await rm(root, { recursive: true, force: true });
  }
}

describe("parseSshHostsFromConfigText", () => {
  it("parses simple Host aliases", () => {
    const text = `
Host foo
  HostName example.com

Host bar baz
  User ubuntu
`;

    expect(parseSshHostsFromConfigText(text)).toEqual(["foo", "bar", "baz"]);
  });

  it("ignores wildcard and negated entries", () => {
    const text = `
Host *
  ForwardAgent no

Host foo*
  HostName example.com

Host !bad good
  HostName example.org
`;

    expect(parseSshHostsFromConfigText(text)).toEqual(["good"]);
  });

  it("ignores comments", () => {
    const text = `
# Host commented
Host alpha # trailing comment
  HostName example.com
`;

    expect(parseSshHostsFromConfigText(text)).toEqual(["alpha"]);
  });

  it("returns missing configured hosts as a semantic failure", async () => {
    const previousConfigPath = process.env.LILAC_SSH_CONFIG_PATH;
    process.env.LILAC_SSH_CONFIG_PATH = path.join(tmpdir(), `missing-ssh-${crypto.randomUUID()}`);
    try {
      expect(await new SSH().call("ssh.probe", { host: "missing" })).toMatchObject({
        status: "error",
        error: { kind: "not_found", code: "ssh_not_found", retryable: false },
      });
    } finally {
      if (previousConfigPath === undefined) delete process.env.LILAC_SSH_CONFIG_PATH;
      else process.env.LILAC_SSH_CONFIG_PATH = previousConfigPath;
    }
  });

  it("names the platform of a host that it cannot run on", async () => {
    await withFakeSsh('echo "platform Plan9 x86_64"; echo "base /tmp/lilac"', async () => {
      expect(await new SSH().call("ssh.probe", { host: "fakehost" })).toMatchObject({
        status: "error",
        error: {
          kind: "unavailable",
          code: "ssh_unavailable",
          message: expect.stringContaining("its platform is Plan9 x86_64"),
        },
      });
    });
  });

  it("returns an explicit probe failure when ssh exits nonzero", async () => {
    await withFakeSsh("printf 'Permission denied' >&2; exit 255", async () => {
      expect(await new SSH().call("ssh.probe", { host: "fakehost" })).toMatchObject({
        status: "error",
        error: {
          kind: "unavailable",
          code: "ssh_unavailable",
          message: expect.stringContaining("Permission denied"),
        },
      });
    });
  });

  it("returns an explicit timeout as a semantic timeout failure", async () => {
    await withFakeSsh("exec sleep 0.3", async () => {
      expect(await new SSH().call("ssh.probe", { host: "fakehost", timeoutMs: 10 })).toMatchObject({
        status: "error",
        error: { kind: "timeout", code: "ssh_timeout", message: "SSH probe timed out" },
      });
    });
  });
});
