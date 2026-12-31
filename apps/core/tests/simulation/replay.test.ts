import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SIMULATOR_VERSION, type CaseFile } from "./engine/case-file";
import { scenarioNamed } from "./scenarios";

/** One request, with two turns that take 60 ms for each look at a clock. Core logs something in both. */
const RECORDED: CaseFile = {
  simulator: SIMULATOR_VERSION,
  scenario: "core",
  parameters: scenarioNamed("core").exhaustive[0]!,
  decisions: {
    "tools:message-1": 1,
    "cpu:core#1@core#1>redis.xadd(evt.adapter) answered": 60,
    "cpu:core#1@core#1>redis.xread(out.req.discord:channel-1:message-1) answered": 60,
  },
  observed: { revision: "none", violation: null, traceHash: "none" },
};

/** What the command prints, without its last line, which has the time that it took. */
async function replay(file: string, ...flags: readonly string[]): Promise<string> {
  const command = [process.execPath, path.join(import.meta.dir, "replay.ts"), "replay", file];
  const child = Bun.spawn([...command, "--trace", ...flags], {
    // Core logs nothing where one of these names a test.
    env: { ...process.env, NODE_ENV: "development", JEST_WORKER_ID: undefined },
    stdout: "pipe",
    stderr: "ignore",
  });
  const [printed, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  expect(code).toBe(0);
  return printed.trimEnd().split("\n").slice(0, -1).join("\n");
}

test("a replay has the same events when it prints the logs", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "lilac-replay-"));
  const file = path.join(directory, "case.json");
  try {
    await Bun.write(file, JSON.stringify(RECORDED));
    const [silent, logged] = await Promise.all([replay(file), replay(file, "--logs")]);
    expect(silent).toStartWith("0 core starts (1)");
    expect(logged).toContain("adapter.event.publish");
    expect(logged.slice(-silent.length).split("\n")).toEqual(silent.split("\n"));
  } finally {
    await rm(directory, { recursive: true });
  }
}, 60_000);

const SIMULATOR = "apps/core/tests/simulation/replay.ts";

/** Runs the command for a case that is not there, so that only another simulator can end it well. */
async function replayIn(checkout: string) {
  const command = [process.execPath, path.join(import.meta.dir, "replay.ts"), "replay"];
  const child = Bun.spawn([...command, "case.json", "--trace", "--root", checkout], {
    cwd: import.meta.dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [printed, complaint, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { printed, complaint, code };
}

test("a replay in another checkout uses the simulator there", async () => {
  const checkout = await realpath(await mkdtemp(path.join(tmpdir(), "lilac-checkout-")));
  try {
    const missing = await replayIn(checkout);
    expect(missing.code).toBe(64);
    expect(missing.complaint).toContain(`${checkout} has no simulator`);

    await mkdir(path.join(checkout, path.dirname(SIMULATOR)), { recursive: true });
    await Bun.write(
      path.join(checkout, SIMULATOR),
      "console.log(JSON.stringify([process.cwd(), ...process.argv.slice(2)])); process.exit(2);",
    );
    const { printed, code } = await replayIn(checkout);
    expect(code).toBe(2);
    expect(JSON.parse(printed)).toEqual([
      checkout,
      "replay",
      path.join(import.meta.dir, "case.json"),
      "--trace",
      "--budget",
      "60",
    ]);
  } finally {
    await rm(checkout, { recursive: true });
  }
});
