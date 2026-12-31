import { expect, test } from "bun:test";
import { watch } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { WorkerPool } from "./campaign/pool";
import type { Job } from "./campaign/protocol";

const HOST_LIMIT_MS = 2_000;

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
