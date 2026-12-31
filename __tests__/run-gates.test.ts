import { describe, expect, test } from "bun:test";
import path from "node:path";
import manifest from "../package.json";
import {
  buildGates,
  discoverWorkspaces,
  gateEnvironment,
  gateSettings,
  parseOptions,
  runWithinBudget,
  workspaceInputs,
  type Gate,
} from "../scripts/run-gates";

const workspaces = await discoverWorkspaces();
const inputs = await workspaceInputs(workspaces);

describe("check gates", () => {
  test("every workspace is typechecked and tested", () => {
    const ids = new Set(buildGates(workspaces, { mode: "check" }).map((gate) => gate.id));
    for (const { dir } of workspaces) {
      expect(ids).toContain(`typecheck ${dir}`);
      expect(ids).toContain(`test ${dir}`);
    }
  });

  test("a root test script runs every test file outside the workspaces", async () => {
    const tracked = await Bun.$`git ls-files ${"*.test.ts"}`
      .cwd(path.resolve(import.meta.dir, ".."))
      .text();
    const { scripts } = manifest;
    const commands = `${scripts["test:root"]} ${scripts["test:architecture"]}`;
    const missed = tracked
      .trim()
      .split("\n")
      .filter((file) => !/^(?:apps|packages)\//u.test(file))
      .filter((file) => !commands.includes(`./${path.dirname(file)}`));
    expect(missed).toEqual([]);
  });

  test("a CI shard applies only to the Core tests", () => {
    const sharded = buildGates(workspaces, { mode: "ci", shard: "2/3" }).filter((gate) =>
      gate.command.includes("--shard=2/3"),
    );
    expect(sharded.map((gate) => gate.id)).toEqual(["test apps/core"]);
    expect(sharded[0]?.group).toBe("core");
  });

  test("CI never reuses results", () => {
    expect(parseOptions(["ci", "--group=static"])).toMatchObject({ group: "static", reuse: false });
    expect(parseOptions(["check"]).reuse).toBe(true);
    expect(parseOptions(["check", "--no-reuse"]).reuse).toBe(false);
    expect(() => parseOptions(["check", "--group=web"])).toThrow("Unknown gate group");
  });

  test("CI loads modules afresh for every Core test file", () => {
    const command = (mode: "check" | "ci") =>
      buildGates(workspaces, { mode }).find((gate) => gate.id === "test apps/core")?.command;
    expect(command("ci")).toContain("test:isolated");
    expect(command("check")).toContain("test");
  });

  test("running gates stay within the CPU budget, and every gate runs", async () => {
    const gate = (id: string, cpus?: number): Gate => ({
      id,
      group: "static",
      command: [],
      weight: 1,
      cpus,
    });
    const finish = new Map<string, () => void>();
    const started: string[] = [];
    const allStarted = Promise.withResolvers<void>();
    const done = runWithinBudget(
      [gate("oversized", 9), gate("wide", 3), gate("small"), gate("waits", 0)],
      4,
      (running) => {
        started.push(running.id);
        if (started.length === 4) allStarted.resolve();
        const { promise, resolve } = Promise.withResolvers<void>();
        finish.set(running.id, resolve);
        return promise;
      },
    );
    expect(started).toEqual(["oversized", "waits"]);
    finish.get("oversized")!();
    finish.get("waits")!();
    await allStarted.promise;
    expect(started).toEqual(["oversized", "waits", "wide", "small"]);
    finish.get("wide")!();
    finish.get("small")!();
    await done;
  });

  test("a gate that cannot run fails the check even when another finishes at the same time", async () => {
    const gate = (id: string): Gate => ({ id, group: "static", command: [], weight: 1 });
    const passes = Promise.withResolvers<void>();
    const breaks = Promise.withResolvers<void>();
    const started: string[] = [];
    const done = runWithinBudget([gate("passes"), gate("breaks"), gate("next")], 2, (running) => {
      started.push(running.id);
      if (running.id === "passes") return passes.promise;
      return running.id === "breaks" ? breaks.promise : Promise.resolve();
    });
    passes.resolve();
    breaks.reject(new Error("could not start"));
    await expect(done).rejects.toThrow("could not start");
    expect(started).toEqual(["passes", "breaks", "next"]);
  });

  test("gates do not see provider keys from the host", () => {
    const host = {
      PATH: "/bin",
      REDIS_URL: "redis://host",
      LILAC_STRESS_TIER: "full",
      OPENROUTER_API_KEY: "key",
    };
    expect(gateEnvironment({ env: { RAYON_NUM_THREADS: "4" } }, host)).toEqual({
      PATH: "/bin",
      REDIS_URL: "redis://host",
      LILAC_STRESS_TIER: "full",
      RAYON_NUM_THREADS: "4",
    });
  });

  test("worker counts fit the machine", () => {
    expect(gateSettings("check", 32)).toEqual({ cpuBudget: 20, coreTestWorkers: 10 });
    expect(gateSettings("ci", 4)).toEqual({ cpuBudget: 4, coreTestWorkers: 4 });
  });
});

describe("reused results", () => {
  test("follow declared workspace dependencies transitively", () => {
    expect([...inputs.get("packages/coding-tools")!]).toEqual(
      expect.arrayContaining(["packages/agent", "packages/fs", "packages/utils"]),
    );
  });

  test("follow relative imports and fixtures read from another workspace", () => {
    // Core tests import packages/client by relative path, read the runner's seccomp profile, and
    // simulate the web client.
    expect([...inputs.get("apps/core")!]).toEqual(
      expect.arrayContaining(["packages/client", "packages/computer-use-runner", "apps/web"]),
    );
    // A utils test imports `../../agent/...`, which names no workspace root.
    expect(inputs.get("packages/utils")).toContain("packages/agent");
  });

  test("ignore workspace paths named in comments and test strings", () => {
    // client-protocol and utils tests use Core paths as data; tui mentions none.
    expect(inputs.get("packages/client-protocol")).not.toContain("apps/core");
    expect(inputs.get("packages/utils")).not.toContain("apps/core");
    expect(inputs.get("apps/tui")).not.toContain("apps/core");
  });

  test("ignore paths into ignored build output", () => {
    // The native surface serves `apps/web/dist`, which is built output rather than a gate input.
    expect(inputs.get("packages/surface-native")).not.toContain("apps/web");
  });
});
