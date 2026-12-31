import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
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
