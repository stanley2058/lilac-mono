import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { failureOf, type Failure } from "./findings";
import type { JobOutcome, WorkerPool } from "./pool";
import type { Parameters } from "../engine/run-case";
import type { Job } from "./protocol";

/** Small, so that all workers share the first cases, where most plants are caught. */
const CASES_PER_BATCH = 4;
const SUFFIX = ".patch";

export type Plant = {
  readonly name: string;
  readonly file: string;
  readonly scenario: string;
  readonly cases: number;
  /** What every case has, because the plant does nothing without it. */
  readonly parameters: Parameters;
  /** No check notices it yet. */
  readonly isExpectedToBeMissed: boolean;
};

type Found = Pick<Failure, "key" | "kind"> & { readonly cases: number };
type Drawn = Pick<Plant, "scenario" | "parameters">;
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

/** Reads `host=remote, channels=2`. */
function parametersIn(text: string): Parameters {
  const pairs = text.split(",").map((pair) => pair.trim().split("="));
  return Object.fromEntries(
    pairs.map(([name, value]) => {
      if (!name || !value) throw new Error(`"${text}" must be a list such as "host=remote"`);
      return [name, /^\d+$/u.test(value) ? Number(value) : value];
    }),
  );
}

/** Reads the lines before the patch, which `git apply` ignores. */
export async function readPlant(file: string): Promise<Plant> {
  const lines = (await Bun.file(file).text()).split(/^diff /mu, 1)[0]!.split("\n");
  const value = (name: string): string | undefined =>
    lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
  const scenario = value("scenario");
  const cases = Number(value("cases"));
  const expected = value("expected");
  const parameters = value("parameters");
  if (!scenario || !Number.isInteger(cases) || cases < 1) {
    throw new Error(`${file} must begin with the lines "scenario: <name>" and "cases: <count>"`);
  }
  if (expected !== undefined && expected !== "missed") {
    throw new Error(`${file} expects "${expected}". Only "expected: missed" has a meaning.`);
  }
  const name = path.basename(file, SUFFIX);
  return {
    name,
    file,
    scenario,
    cases,
    parameters: parameters === undefined ? {} : parametersIn(parameters),
    isExpectedToBeMissed: expected === "missed",
  };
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

function seeded({ scenario, parameters }: Drawn, index: number): Job {
  const seed = Number(Bun.hash(`plant/${index}`) & 0xffff_ffffn);
  return { kind: "seed", index, scenario, seed, repeat: false, avoid: [], forced: parameters };
}

function foundIn(scenario: string, index: number, { reports, failure }: JobOutcome): Found[] {
  const failures: Pick<Failure, "key" | "kind">[] = reports.flatMap(
    (report) => failureOf(scenario, report) ?? [],
  );
  if (failure !== undefined) failures.push({ key: `${scenario}/host/${failure}`, kind: "host" });
  return failures.map(({ key, kind }) => ({ key, kind, cases: index + 1 }));
}

/** Plays single cases in the checkout without a plant. */
class Control {
  readonly #failures = new Map<string, Promise<readonly Found[]>>();

  constructor(private readonly pool: WorkerPool) {}

  async hasToo(drawn: Drawn, { key, cases }: Found): Promise<boolean> {
    const name = `${drawn.scenario}/${JSON.stringify(drawn.parameters)}/${cases}`;
    const failures = this.#failures.get(name) ?? this.#play(drawn, cases - 1);
    this.#failures.set(name, failures);
    return (await failures).some((failure) => failure.key === key);
  }

  async #play(drawn: Drawn, index: number): Promise<readonly Found[]> {
    const outcomes = await this.pool.run([[seeded(drawn, index)]]);
    return foundIn(drawn.scenario, index, outcomes.get(index)!);
  }
}

type Search = {
  readonly caught?: Found;
  /** What only the plant causes, but no check says. */
  readonly others: readonly Found[];
  /** What also fails without the plant. */
  readonly old: readonly Found[];
};

/** Stops at the first case that a check fails only because of the plant. The number of workers does not change it. */
async function searchFor(plant: Plant, pool: WorkerPool, control: Control): Promise<Search> {
  const { scenario, cases } = plant;
  const failures = new Map<number, readonly Found[]>();
  const old = new Map<string, Found>();
  let next = 0;
  // A plant that breaks the simulator or its process has not failed a check.
  const isNew = ({ key, kind }: Found): boolean => kind === "violation" && !old.has(key);
  const candidate = (): Found | undefined => {
    for (; failures.has(next); next += 1) {
      const found = failures.get(next)!.find(isNew);
      if (found) return found;
    }
    return undefined;
  };

  for (;;) {
    const isEnough = new AbortController();
    const rest = Array.from({ length: cases }, (_, index) => index)
      .filter((index) => !failures.has(index))
      .map((index) => seeded(plant, index));
    await pool.run(inBatches(rest), isEnough.signal, (index, outcome) => {
      failures.set(index, foundIn(scenario, index, outcome));
      if (candidate()) isEnough.abort();
    });
    const found = candidate();
    if (!found) break;
    if (!(await control.hasToo(plant, found)))
      return { caught: found, others: [], old: [...old.values()] };
    old.set(found.key, found);
  }

  const others = new Map<string, Found>();
  for (let index = 0; index < cases; index += 1) {
    for (const found of failures.get(index)!) {
      if (old.has(found.key) || others.has(found.key)) continue;
      const known = (await control.hasToo(plant, found)) ? old : others;
      known.set(found.key, found);
    }
  }
  return { others: [...others.values()], old: [...old.values()] };
}

function inBatches(jobs: readonly Job[]): readonly (readonly Job[])[] {
  return Array.from({ length: Math.ceil(jobs.length / CASES_PER_BATCH) }, (_, batch) =>
    jobs.slice(batch * CASES_PER_BATCH, (batch + 1) * CASES_PER_BATCH),
  );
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
 * Tells for each planted bug whether a check notices it. What the same case also fails without the bug does not count.
 * Returns whether every plant applied and was caught, and no case failed without its plant.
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
  using controlPool = pools(control);
  const withoutPlant = new Control(controlPool);
  const search = async (root: string, plant: Plant): Promise<Search> => {
    using pool = pools(root);
    return await searchFor(plant, pool, withoutPlant);
  };
  let isGood = true;

  for (const plant of plants) {
    const directory = path.join(copies, plant.name);
    await copy(directory);
    const refused = await plantIn(directory, plant);
    if (refused !== undefined) {
      log(`${plant.name}: DOES NOT APPLY\n  ${refused.replaceAll("\n", "\n  ")}`);
      isGood = false;
      continue;
    }
    const { caught, others, old } = await search(directory, plant);
    await rm(directory, { recursive: true, force: true });
    log(`${plant.name}: ${verdictOn(plant, caught)}`);
    for (const { key, cases } of old) log(`  ${key} FAILS without the plant too, in case ${cases}`);
    if (old.length > 0) isGood = false;
    if (caught) continue;
    for (const { key, cases } of others) log(`  no check, but ${key} in case ${cases}`);
    if (!plant.isExpectedToBeMissed) isGood = false;
  }
  return isGood;
}
