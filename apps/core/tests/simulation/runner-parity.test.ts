import { expect, test } from "bun:test";
import path from "node:path";
import { compareRunners } from "./parity/runner-compare";

const ROOT = path.resolve(import.meta.dir, "../../../..");
const FIXED = 20;
/** Compares the seeds from 1 to this number instead. */
const COUNT = Number(process.env.RUNNER_PARITY_SEEDS ?? FIXED);

test(
  "the simulated runner answers the client of the runner as the real one does",
  async () => {
    const seeds = Array.from({ length: COUNT }, (_, index) => index + 1);
    const compared = await compareRunners({ root: ROOT, seeds, steps: 14 });
    const differences = compared.flatMap(({ seed, difference }) =>
      difference ? [`Seed ${seed}: ${difference}`] : [],
    );
    expect(differences.slice(0, 3).join("\n\n")).toBe("");
    expect(compared).toHaveLength(COUNT);
    const all = compared.flatMap(({ trace }) => trace).join("\n");
    for (const seen of ['"changesMade":true', '"status":"applied"', "STALE_ANCHOR", "SIGKILL"])
      expect(all).toContain(seen);
  },
  20_000 + COUNT * 1_000,
);
