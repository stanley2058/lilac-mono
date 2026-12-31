import { expect, test } from "bun:test";
import { watch } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Campaign } from "./campaign/campaign";
import { WorkerPool } from "./campaign/pool";
import type { Job } from "./campaign/protocol";
import { report } from "./campaign/report";
import { CampaignStore, type CampaignSettings } from "./campaign/state";
import { readCase, SIMULATOR_VERSION } from "./engine/case-file";
import { RecordedChooser } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { loadProduction, REPOSITORY } from "./production";
import { scenarioNamed } from "./scenarios";

const CASES_PER_ROUND = 100;
const CASES = 450;
/** A busy machine must not make a working case look hung, because its workers have the lowest priority. */
const HOST_LIMIT_MS = 2_000;

async function campaign(directory: string, scenarios: readonly string[]) {
  const settings: CampaignSettings = {
    id: path.basename(directory),
    revision: "test",
    root: REPOSITORY,
    simulator: SIMULATOR_VERSION,
    bun: Bun.version,
    seed: 11,
    scenarios,
    casesPerRound: CASES_PER_ROUND,
    startedAt: "2027-01-01T00:00:00.000Z",
  };
  const store = new CampaignStore(directory);
  await store.create(settings);
  /** Continues from what the store holds, as a new process would. */
  const run = async (workers: number, cases: number) => {
    const state = await store.load();
    using pool = new WorkerPool(REPOSITORY, workers, directory, HOST_LIMIT_MS);
    const limits = { durationMs: 60_000, cases, bytes: Number.POSITIVE_INFINITY };
    await new Campaign(settings, store, state, pool, () => {}).run(
      limits,
      new AbortController().signal,
    );
    return state;
  };
  return { store, run };
}

test("a process that ends before it gets its jobs fails one of them at a time", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "lilac-pool-"));
  try {
    const worker = path.join(directory, "apps/core/tests/simulation/campaign/worker.ts");
    await Bun.write(worker, `process.send({ kind: "ready" });\nprocess.exit(3);\n`);
    using pool = new WorkerPool(directory, 2, directory, HOST_LIMIT_MS);
    const job = (index: number): Job => ({
      kind: "control",
      index,
      scenario: "self-check",
      parameters: {},
    });
    const failure = "its process ended with 3";
    expect(
      [...(await pool.run([[job(1), job(2)], [job(3)]]))].toSorted(([a], [b]) => a - b),
    ).toEqual([1, 2, 3].map((index) => [index, { reports: [], failure }]));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the end of the time stops a batch, and keeps the jobs that finished", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "lilac-pool-"));
  try {
    const worker = path.join(directory, "apps/core/tests/simulation/campaign/worker.ts");
    await Bun.write(
      worker,
      `process.on("message", ({ jobs: [first, second] }) => {
        process.send({ kind: "started", index: first.index });
        process.send({ kind: "done", index: first.index });
        process.send({ kind: "started", index: second.index }, undefined, undefined, () =>
          require("node:fs").writeFileSync(${JSON.stringify(path.join(directory, "busy"))}, ""),
        );
      });
      process.send({ kind: "ready" });`,
    );
    using pool = new WorkerPool(directory, 1, directory);
    const job = (index: number): Job => ({
      kind: "control",
      index,
      scenario: "self-check",
      parameters: {},
    });
    const time = new AbortController();
    // The messages that the worker sent before it wrote the file are read first.
    const watcher = watch(directory, (_, name) => {
      if (name === "busy") setImmediate(() => time.abort());
    });
    const outcomes = await pool.run(
      [
        [job(1), job(2)],
        [job(3), job(4)],
      ],
      time.signal,
    );
    watcher.close();
    expect([...outcomes]).toEqual([[1, { reports: [] }]]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a campaign survives an interruption, and separates failures of cases, fixtures and hosts", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "lilac-campaign-"));
  try {
    const scenarios = ["self-check", "self-check-broken"];
    const whole = await campaign(path.join(directory, "whole"), scenarios);
    const parts = await campaign(path.join(directory, "parts"), scenarios);
    const [expected] = await Promise.all([whole.run(4, CASES), parts.run(3, CASES_PER_ROUND)]);
    const resumed = await parts.run(2, CASES);
    expect(resumed.digest).toBe(expected.digest);
    expect(resumed.totals.cases).toBe(expected.totals.cases);

    const { totals, findings } = expected;
    expect(expected.halted).toHaveProperty("self-check-broken");
    expect(totals.cases + totals.incomplete).toBe(CASES);
    const found = Object.fromEntries(findings.map((finding) => [finding.key, finding]));
    expect(Object.keys(found).toSorted()).toEqual([
      "self-check-broken/always-fails/count",
      "self-check/host/its process ended with 7",
      `self-check/host/no progress for ${HOST_LIMIT_MS} ms`,
      "self-check/no-answer-is-lost/count",
    ]);
    expect(found["self-check/no-answer-is-lost/count"]!.occurrences).toBeGreaterThan(20);
    const broken = found["self-check-broken/always-fails/count"]!;
    expect(broken.variants.map(({ occurrences }) => occurrences)).toEqual([broken.occurrences]);

    const production = await loadProduction();
    for (const finding of findings) {
      for (const variant of finding.variants) {
        for (const file of [variant.file, variant.originalFile]) {
          const recorded = await readCase(path.join(whole.store.directory, file));
          const result = await runCase({
            scenario: scenarioNamed(recorded.scenario),
            production,
            parameters: recorded.parameters,
            chooser: new RecordedChooser(recorded.decisions),
            sharedHost: true,
          });
          expect(result.traceHash).toBe(recorded.observed.traceHash);
        }
      }
    }
    expect(await report(whole.store, expected)).toContain("| Infrastructure failures | 2 |");
    expect((await readdir(path.join(whole.store.directory, "findings"))).length).toBe(2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);
