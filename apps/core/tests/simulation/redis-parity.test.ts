import { expect, test } from "bun:test";
import { TEST_REDIS_URL } from "@stanley2058/lilac-event-bus/tests/helpers/test-redis";
import { compareSeeds } from "./parity/compare";

/**
 * The later ones wait for one another, contend for a claim, meet an expiry, lose the answer of a retry, give up in
 * a long outage, pause and stall.
 */
const FIXED_SEEDS = [1, 2, 3, 4, 5, 6, 380, 148, 197, 16, 72, 133, 26];
/** Compares the seeds from 1 to this number instead. */
const COUNT = Number(process.env.REDIS_PARITY_SEEDS ?? 0);
const SEEDS = COUNT > 0 ? Array.from({ length: COUNT }, (_, index) => index + 1) : FIXED_SEEDS;
const TIMEOUT_MS = 20_000 + SEEDS.length * 1_000;

test(
  "the simulated Redis answers production's bus as Redis does",
  async () => {
    const compared = await compareSeeds({
      url: TEST_REDIS_URL,
      seeds: SEEDS,
      steps: 14,
      parallel: 12,
    });
    const differences = compared.flatMap(({ seed, difference }) =>
      difference ? [`Seed ${seed}: ${difference}`] : [],
    );
    expect(differences.slice(0, 3).join("\n\n")).toBe("");
    expect(compared).toHaveLength(SEEDS.length);
    expect(
      compared.some(({ played }) => played.trace.some((line) => line.endsWith(": commit"))),
    ).toBe(true);
  },
  TIMEOUT_MS,
);
