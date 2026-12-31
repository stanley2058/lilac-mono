import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { Campaign } from "./campaign/campaign";
import { plantFiles, readPlant, runPlants } from "./campaign/plants";
import { WorkerPool } from "./campaign/pool";
import { report } from "./campaign/report";
import {
  CAMPAIGN_FORMAT,
  CampaignStore,
  STATE_ROOT,
  type CampaignSettings,
  type Triage,
} from "./campaign/state";
import { SIMULATOR_VERSION } from "./engine/case-file";
import { copyCheckout, copyCommit, REPOSITORY, revisionOf, snapshot } from "./production";
import { scenarioNames, scenarioNamed } from "./scenarios";

const USAGE = `Searches for failures under simulated faults, for as long as you allow.

  bun run fuzz [--duration 10m] [--cases <count>] [--workers 8] [--scenario <name>]... [--seed <number>]
  bun run fuzz --resume <campaign>       Continues an interrupted campaign.
  bun run fuzz --explore <deviations>    Runs every case with at most this many deviations.
  bun run fuzz:report [<campaign>] [--finding F-0001 --mark product|harness|infrastructure|known
                                    [--confirmed] [--note <text>]]
  bun run fuzz:plants [<name>...] [--workers 8]
                                         Plants known bugs, one at a time, and tells which of them a check catches.

A campaign runs the committed code. --dirty runs this checkout with its changes instead. State is kept in
~/.local/state/lilac-fuzz. Workers use the lowest priority, at most half of the CPUs, 24 GB of memory
and 20 GB of disk.`;

const MEMORY = "24G";
/** Enough for a few seconds of work, which is what an interruption repeats. */
const CASES_PER_ROUND = 1_920;
const DISK_BYTES = 20 * 1024 ** 3;
/** Other programs can fill /tmp during a long campaign. */
const SCRATCH = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
const PLANTS = path.join(import.meta.dir, "plants");
/** Set inside the scope, to the number of workers. */
const IN_SCOPE = "LILAC_FUZZ_SCOPE_WORKERS";
const UNITS: Readonly<Record<string, number>> = { s: 1_000, m: 60_000, h: 3_600_000 };
const TRIAGE: readonly Triage[] = ["product", "harness", "infrastructure", "known"];

function duration(text: string): number {
  const match = /^(\d+)([smh])$/u.exec(text);
  if (!match) throw new Error(`${text} is not a duration such as 90s, 10m or 72h`);
  return Number(match[1]) * UNITS[match[2]!]!;
}

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    duration: { type: "string", default: "10m" },
    cases: { type: "string" },
    workers: { type: "string", default: "8" },
    scenario: { type: "string", multiple: true },
    seed: { type: "string" },
    resume: { type: "string" },
    explore: { type: "string" },
    dirty: { type: "boolean", default: false },
    finding: { type: "string" },
    mark: { type: "string" },
    confirmed: { type: "boolean" },
    note: { type: "string" },
    help: { type: "boolean", default: false },
  },
});

async function printReport(name: string | undefined): Promise<void> {
  const store = await CampaignStore.find(name);
  const state = await store.load();
  if (values.finding) {
    const finding = state.findings.find((candidate) => candidate.id === values.finding);
    if (!finding) throw new Error(`The campaign has no finding ${values.finding}`);
    const triage = TRIAGE.find((candidate) => candidate === values.mark);
    if (values.mark && !triage) throw new Error(`--mark takes one of: ${TRIAGE.join(", ")}`);
    if (triage) finding.triage = triage;
    if (values.confirmed) finding.confirmed = true;
    if (values.note) finding.note = values.note;
    await store.save(state);
  }
  const text = await report(store, state);
  await Bun.write(path.join(store.directory, "report.md"), text);
  console.log(text);
}

/** Runs this command again under limits for all of its processes together. */
async function enterScope(workers: number): Promise<never> {
  const limits = [
    `MemoryMax=${MEMORY}`,
    "MemorySwapMax=0",
    "CPUWeight=idle",
    `CPUQuota=${workers * 100}%`,
  ];
  const child = Bun.spawn(
    [
      "systemd-run",
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      // Whoever started this in a slice with limits means them for the workers too.
      "--slice-inherit",
      ...limits.map((limit) => `--property=${limit}`),
      process.execPath,
      ...process.argv.slice(1),
    ],
    {
      env: { ...process.env, [IN_SCOPE]: String(workers) },
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
  process.exit(await child.exited);
}

async function testedRevision(): Promise<string> {
  const revision = await revisionOf(REPOSITORY);
  if (!revision.includes("+") || values.dirty) return revision;
  throw new Error("The checkout has uncommitted changes. Commit them, or pass --dirty.");
}

async function newCampaign(): Promise<CampaignSettings> {
  const scenarios = values.scenario ?? scenarioNames();
  for (const name of scenarios) scenarioNamed(name);
  const revision = await testedRevision();
  const startedAt = new Date().toISOString();
  const seed = values.seed ? Number(values.seed) : Date.now() % 1_000_000_000;
  return {
    format: CAMPAIGN_FORMAT,
    id: `${startedAt.slice(0, 19).replace(/[:T]/gu, "-")}-${revision.slice(0, 9)}`,
    revision,
    root: values.dirty ? REPOSITORY : await snapshot(revision),
    simulator: SIMULATOR_VERSION,
    bun: Bun.version,
    seed,
    scenarios,
    casesPerRound: CASES_PER_ROUND,
    startedAt,
  };
}

/** Tells how many workers to use, in a process that has the limits. */
async function limitedWorkers(): Promise<number> {
  const half = Math.max(1, Math.floor(availableParallelism() / 2));
  // The CPU limit of the scope changes how many CPUs a process inside it sees.
  const workers = Number(process.env[IN_SCOPE] ?? Math.min(Number(values.workers), half));
  if (!process.env[IN_SCOPE] && Bun.which("systemd-run")) await enterScope(workers);
  return workers;
}

async function plantBugs(names: readonly string[]): Promise<boolean> {
  const workers = await limitedWorkers();
  const files = await plantFiles(PLANTS, names);
  const plants = await Promise.all(files.map(readPlant));
  const revision = await testedRevision();
  const temporary = await mkdtemp(path.join(SCRATCH, "lilac-plants-"));
  // Beside the other copies, so that the package manager can link its files instead of copying them.
  await mkdir(STATE_ROOT, { recursive: true });
  const copies = await mkdtemp(path.join(STATE_ROOT, "plants-"));
  const remove = () =>
    Promise.all(
      [temporary, copies].map((directory) => rm(directory, { recursive: true, force: true })),
    );
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => void remove().finally(() => process.exit(130)));
  }
  try {
    return await runPlants({
      plants,
      control: values.dirty ? REPOSITORY : await snapshot(revision),
      copies,
      copy: (directory) =>
        values.dirty ? copyCheckout(directory) : copyCommit(revision, directory),
      pools: (root) => new WorkerPool(root, workers, temporary),
      log: (line) => console.log(line),
    });
  } finally {
    await remove();
  }
}

async function runCampaign(): Promise<void> {
  const workers = await limitedWorkers();
  const resumed = values.resume ? await CampaignStore.find(values.resume) : undefined;
  const settings = resumed ? await resumed.resumable() : await newCampaign();
  const store = resumed ?? CampaignStore.in(settings.id);
  if (!resumed) await store.create(settings);
  const state = await store.load();
  console.log(`${settings.id}: ${workers} workers, state in ${store.directory}`);

  const stopping = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (stopping.signal.aborted) process.exit(130);
      console.log(
        "Stopping after this round. Press again to stop now. The round then runs again later.",
      );
      stopping.abort();
    });
  }
  const temporary = await mkdtemp(path.join(SCRATCH, "lilac-fuzz-"));
  using pool = new WorkerPool(settings.root, workers, temporary);
  const campaign = new Campaign(settings, store, state, pool, (line) => console.log(line));
  if (values.explore) {
    await campaign.explore(Number(values.explore));
    await store.save(state);
  } else {
    const reason = await campaign.run(
      {
        durationMs: duration(values.duration),
        cases: values.cases ? Number(values.cases) : Number.POSITIVE_INFINITY,
        bytes: DISK_BYTES,
      },
      stopping.signal,
    );
    console.log(`The campaign ended because ${reason}. Digest ${state.digest}.`);
  }
  await rm(temporary, { recursive: true, force: true });
  await Bun.write(path.join(store.directory, "report.md"), await report(store, state));
  const { totals, findings } = state;
  console.log(
    `${totals.cases} cases, ${findings.length} findings. Read ${path.join(store.directory, "report.md")}`,
  );
}

if (values.help) console.log(USAGE);
else if (positionals[0] === "report") await printReport(positionals[1]);
else if (positionals[0] === "plants") {
  if (!(await plantBugs(positionals.slice(1)))) process.exit(1);
} else if (positionals.length > 0) throw new Error(USAGE);
else await runCampaign();
process.exit(0);
