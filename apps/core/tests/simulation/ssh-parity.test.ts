import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import path from "node:path";
import { sshExecBash } from "@stanley2058/lilac-execution/ssh/ssh-exec";
import { useRemoteRunnerHosts } from "../../../../packages/execution/tests/ssh/remote-runner-hosts";
import { sshRunner } from "../../../../packages/execution/src/ssh/ssh-runner";
import { compareHosts } from "./parity/ssh-compare";

const ROOT = path.resolve(import.meta.dir, "../../../..");
const hosts = useRemoteRunnerHosts("parity");

test("a simulated host answers the SSH client as one with the real runner does", async () => {
  const name = hosts.freshHost();
  const home = path.join(hosts.remoteHome, name);
  const { model, real } = await compareHosts(
    ROOT,
    {
      name,
      home,
      exec: sshExecBash,
      disconnect: () => sshRunner(name).close(),
      removeRunner: () => rm(path.join(home, ".cache/lilac"), { recursive: true }),
    },
    () => hosts.calls(name),
  );
  expect(model).toEqual([...real]);
  expect(real.at(-1)).toBe("probe, upload, serve, serve, serve, probe, upload, serve");
}, 30_000);
