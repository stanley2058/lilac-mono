import { mkdir, readdir, rename } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { SIMULATOR_VERSION, type CaseFile } from "../engine/case-file";
import type { SavedCorpus } from "./corpus";

export const STATE_ROOT = path.join(
  process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local/state"),
  "lilac-fuzz",
);
const CAMPAIGNS = path.join(STATE_ROOT, "campaigns");

/** Raise it when a campaign that began before can no longer continue. Its report stays readable. */
export const CAMPAIGN_FORMAT = 2;

export type CampaignSettings = {
  /** Absent in the first one. */
  readonly format?: number;
  readonly id: string;
  readonly revision: string;
  readonly root: string;
  readonly simulator: number;
  readonly bun: string;
  readonly seed: number;
  readonly scenarios: readonly string[];
  readonly casesPerRound: number;
  readonly startedAt: string;
};

export type Variant = {
  /** Names of the decisions that the smallest example needs, without request and instance numbers. */
  readonly conditions: readonly string[];
  /** What its smallest example has near the failure, see `causeOf`. Absent in campaigns of the first format. */
  readonly cause?: string;
  occurrences: number;
  readonly file: string;
  readonly originalFile: string;
  readonly originalDecisions: number;
  readonly originalEvents: number;
  readonly decisions: number;
  readonly replayMs: number;
};

export type Triage = "awaiting investigation" | "product" | "harness" | "infrastructure" | "known";

export type Finding = {
  readonly id: string;
  readonly key: string;
  readonly kind: "violation" | "exhausted" | "defect" | "nondeterministic" | "host";
  readonly scenario: string;
  readonly detail: string;
  occurrences: number;
  readonly variants: Variant[];
  /** What unreduced cases had near the failure, for each kind of them that was minimized. */
  readonly examined?: string[];
  triage: Triage;
  confirmed: boolean;
  note?: string;
};

export type Totals = {
  rounds: number;
  cases: number;
  incomplete: number;
  repeated: number;
  events: number;
  virtualMs: number;
  crashes: number;
  violations: number;
  hostMs: number;
  /** How often each kind of fault was chosen. */
  faults: Record<string, number>;
};

export type CampaignState = {
  /** The next case. Every case before it is counted exactly once. */
  nextIndex: number;
  totals: Totals;
  findings: Finding[];
  /** By scenario. */
  corpora: Record<string, SavedCorpus>;
  /** By scenario, in campaigns of the first format. */
  readonly features?: Readonly<Record<string, readonly number[]>>;
  /** How many cases of each scenario have run. */
  ran: Record<string, number>;
  /** Changes when any case behaves differently, and does not depend on the number of workers. */
  digest: string;
  halted: Record<string, string>;
  /** Control cases of each scenario that failed in a row. */
  failedControls: Record<string, number>;
};

export function emptyState(): CampaignState {
  return {
    nextIndex: 0,
    totals: {
      rounds: 0,
      cases: 0,
      incomplete: 0,
      repeated: 0,
      events: 0,
      virtualMs: 0,
      crashes: 0,
      violations: 0,
      hostMs: 0,
      faults: {},
    },
    findings: [],
    corpora: {},
    ran: {},
    digest: "",
    halted: {},
    failedControls: {},
  };
}

/** Everything that a campaign keeps, in one directory. A round counts once its state file is in place. */
export class CampaignStore {
  constructor(readonly directory: string) {}

  static in(id: string): CampaignStore {
    return new CampaignStore(path.join(CAMPAIGNS, id));
  }

  static async find(name: string | undefined): Promise<CampaignStore> {
    if (name?.includes("/")) return new CampaignStore(path.resolve(name));
    const ids = (await readdir(CAMPAIGNS).catch(() => [])).toSorted();
    const id = name ?? ids.at(-1);
    if (!id || !ids.includes(id)) throw new Error(`No campaign ${name ?? "yet"} in ${CAMPAIGNS}`);
    return CampaignStore.in(id);
  }

  async create(settings: CampaignSettings): Promise<void> {
    await mkdir(path.join(this.directory, "findings"), { recursive: true });
    await this.#replace("campaign.json", settings);
  }

  async settings(): Promise<CampaignSettings> {
    return (await Bun.file(path.join(this.directory, "campaign.json")).json()) as CampaignSettings;
  }

  /** The settings of a campaign that this version of the runner can continue. */
  async resumable(): Promise<CampaignSettings> {
    const settings = await this.settings();
    if (settings.simulator === SIMULATOR_VERSION && settings.format === CAMPAIGN_FORMAT) {
      return settings;
    }
    throw new Error(
      `Another version of the runner started ${settings.id}. Continue it with its own copy:\n` +
        `  bun run --cwd ${settings.root} fuzz --resume ${this.directory}`,
    );
  }

  async load(): Promise<CampaignState> {
    const file = Bun.file(path.join(this.directory, "state.json"));
    return (await file.exists()) ? { ...emptyState(), ...(await file.json()) } : emptyState();
  }

  async save(state: CampaignState): Promise<void> {
    await this.#replace("state.json", state);
  }

  /** Written before the state that names it, so an interrupted round leaves at most an unused file. */
  async saveCase(finding: string, name: string, recorded: CaseFile): Promise<string> {
    const file = path.join("findings", finding, name);
    await mkdir(path.join(this.directory, "findings", finding), { recursive: true });
    await this.#replace(file, recorded);
    return file;
  }

  async bytes(): Promise<number> {
    const measured = await Bun.$`du -sb ${this.directory}`.text();
    return Number.parseInt(measured, 10);
  }

  async #replace(name: string, value: unknown): Promise<void> {
    const file = path.join(this.directory, name);
    await Bun.write(`${file}.next`, JSON.stringify(value));
    await rename(`${file}.next`, file);
  }
}
