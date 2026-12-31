import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { failureOf, type Failure } from "./findings";
import type { WorkerPool } from "./pool";
import type { Job } from "./protocol";

/** Fixed, so that the answer does not depend on the number of workers. */
const CASES_PER_ROUND = 120;
const CASES_PER_BATCH = 20;
const SUFFIX = ".patch";

export type Plant = {
  readonly name: string;
  readonly file: string;
  readonly scenario: string;
  readonly cases: number;
  /** No check notices it yet. */
  readonly isExpectedToBeMissed: boolean;
};

type Found = Pick<Failure, "key" | "kind"> & { readonly cases: number };
type Pools = (root: string) => WorkerPool;

export async function plantFiles(directory: string, names: readonly string[]): Promise<string[]> {
  const known = (await readdir(directory))
    .filter((file) => file.endsWith(SUFFIX))
    .map((file) => file.slice(0, -SUFFIX.length))
    .toSorted();
  const unknown = names.filter((name) => !known.includes(name));
  if (unknown.length > 0) {
    throw new Error(`No plant is named ${unknown.join(" or ")}. Use some of: ${known.join(", ")}`);
  }
  const wanted = names.length > 0 ? names : known;
  return wanted.map((name) => path.join(directory, `${name}${SUFFIX}`));
}

/** Reads the lines before the patch, which `git apply` ignores. */
export async function readPlant(file: string): Promise<Plant> {
  const lines = (await Bun.file(file).text()).split(/^diff /mu, 1)[0]!.split("\n");
  const value = (name: string): string | undefined =>
    lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
  const scenario = value("scenario");
  const cases = Number(value("cases"));
  const expected = value("expected");
  if (!scenario || !Number.isInteger(cases) || cases < 1) {
    throw new Error(`${file} must begin with the lines "scenario: <name>" and "cases: <count>"`);
  }
  if (expected !== undefined && expected !== "missed") {
    throw new Error(`${file} expects "${expected}". Only "expected: missed" has a meaning.`);
  }
  const name = path.basename(file, SUFFIX);
  return { name, file, scenario, cases, isExpectedToBeMissed: expected === "missed" };
}

/** Returns why the patch does not apply, if it does not. */
async function plantIn(directory: string, { file }: Plant): Promise<string | undefined> {
  // Inside another repository, git would skip every file that is not below its own directory.
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(directory) };
  const { exitCode, stderr } = await Bun.$`git apply ${path.resolve(file)}`
    .cwd(directory)
    .env(env)
    .nothrow()
    .quiet();
  return exitCode === 0 ? undefined : stderr.toString().trim();
}

function seeded(scenario: string, index: number): Job {
  const seed = Number(Bun.hash(`plant/${index}`) & 0xffff_ffffn);
  return { kind: "seed", index, scenario, seed, repeat: false, avoid: [] };
}

/** The first case of every failure, until `isEnough` or until all cases have run. */
async function failuresOf(
  pool: WorkerPool,
  { scenario, cases }: Pick<Plant, "scenario" | "cases">,
  isEnough: (failures: ReadonlyMap<string, Found>) => boolean,
): Promise<ReadonlyMap<string, Found>> {
  const found = new Map<string, Found>();
  for (let start = 0; start < cases && !isEnough(found); start += CASES_PER_ROUND) {
    const jobs = Array.from({ length: Math.min(CASES_PER_ROUND, cases - start) }, (_, offset) =>
      seeded(scenario, start + offset),
    );
    const batches = Array.from({ length: Math.ceil(jobs.length / CASES_PER_BATCH) }, (_, batch) =>
      jobs.slice(batch * CASES_PER_BATCH, (batch + 1) * CASES_PER_BATCH),
    );
    const outcomes = await pool.run(batches);
    for (const { index } of jobs) {
      const { reports, failure } = outcomes.get(index)!;
      const failures: Pick<Failure, "key" | "kind">[] = reports.flatMap(
        (report) => failureOf(scenario, report) ?? [],
      );
      if (failure !== undefined)
        failures.push({ key: `${scenario}/host/${failure}`, kind: "host" });
      for (const { key, kind } of failures) {
        if (!found.has(key)) found.set(key, { key, kind, cases: index + 1 });
      }
    }
  }
  return found;
}

async function runControl(
  pools: Pools,
  root: string,
  scenario: string,
  cases: number,
): Promise<ReadonlyMap<string, Found>> {
  using pool = pools(root);
  return await failuresOf(pool, { scenario, cases }, () => false);
}

async function runPlant(
  pools: Pools,
  root: string,
  plant: Plant,
  known: ReadonlyMap<string, Found>,
): Promise<{ readonly caught?: Found; readonly others: readonly Found[] }> {
  // A plant that breaks the simulator or its process has not failed a check.
  const isCaught = ({ key, kind }: Found): boolean => kind === "violation" && !known.has(key);
  using pool = pools(root);
  const found = await failuresOf(pool, plant, (failures) => [...failures.values()].some(isCaught));
  const failures = [...found.values()];
  return { caught: failures.find(isCaught), others: failures.filter(({ key }) => !known.has(key)) };
}

function verdictOn(plant: Plant, caught: Found | undefined): string {
  const { cases, isExpectedToBeMissed } = plant;
  if (caught) {
    const text = `caught by ${caught.key}, after ${caught.cases} of ${cases} cases`;
    return isExpectedToBeMissed ? `${text}. Remove its line "expected: missed"` : text;
  }
  return isExpectedToBeMissed ? `missed, as expected, ${cases} cases` : `MISSED, ${cases} cases`;
}

/**
 * Tells for each planted bug whether a check notices it. What also fails without the bug does not count.
 * Returns whether every plant applied and was caught, and the cases without a plant passed.
 */
export async function runPlants(input: {
  readonly plants: readonly Plant[];
  /** A checkout without a plant. */
  readonly control: string;
  /** Holds one copy at a time. */
  readonly copies: string;
  readonly copy: (directory: string) => Promise<void>;
  readonly pools: Pools;
  readonly log: (line: string) => void;
}): Promise<boolean> {
  const { plants, control, copies, copy, pools, log } = input;
  const controls = new Map<string, ReadonlyMap<string, Found>>();
  let isGood = true;

  for (const [scenario, group] of Map.groupBy(plants, (plant) => plant.scenario)) {
    const cases = Math.max(...group.map((plant) => plant.cases));
    const failures = await runControl(pools, control, scenario, cases);
    controls.set(scenario, failures);
    log(`${scenario} without a plant: ${failures.size === 0 ? "clean" : "FAILS"}, ${cases} cases`);
    for (const { key, cases: at } of failures.values()) log(`  ${key}, first in case ${at}`);
    if (failures.size > 0) isGood = false;
  }

  for (const plant of plants) {
    const directory = path.join(copies, plant.name);
    await copy(directory);
    const refused = await plantIn(directory, plant);
    if (refused !== undefined) {
      log(`${plant.name}: DOES NOT APPLY\n  ${refused.replaceAll("\n", "\n  ")}`);
      isGood = false;
      continue;
    }
    const { caught, others } = await runPlant(
      pools,
      directory,
      plant,
      controls.get(plant.scenario)!,
    );
    await rm(directory, { recursive: true, force: true });
    log(`${plant.name}: ${verdictOn(plant, caught)}`);
    if (caught) continue;
    for (const { key, cases } of others) log(`  no check, but ${key} in case ${cases}`);
    if (!plant.isExpectedToBeMissed) isGood = false;
  }
  return isGood;
}
