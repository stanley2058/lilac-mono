import type { Simulation } from "../../engine/simulation";
import { TERMINAL, type RunRow, type TriggerRow } from "./tables";

const MINUTE_MS = 60_000;
const KOLKATA_MS = 330 * MINUTE_MS;
const DAYS_AHEAD = 2;

export type Zone = "utc" | "kolkata" | "minutely";

/** Cron expressions with a second description of when they fire. The simulated day begins at 00:00 UTC. */
export const CRONS: Readonly<
  Record<
    Zone,
    {
      readonly expression: string;
      readonly timezone?: string;
      readonly fires: (hour: number, minute: number) => boolean;
      readonly offsetMs: number;
    }
  >
> = {
  utc: { expression: "*/3 * * * *", fires: (_, minute) => minute % 3 === 0, offsetMs: 0 },
  minutely: { expression: "* * * * *", fires: () => true, offsetMs: 0 },
  // 05:30 there is 00:00 in UTC.
  kolkata: {
    expression: "30-59/4 5 * * *",
    timezone: "Asia/Kolkata",
    fires: (hour, minute) => hour === 5 && minute >= 30 && (minute - 30) % 4 === 0,
    offsetMs: KOLKATA_MS,
  },
};

export type Schedule =
  | { readonly kind: "timestamp"; readonly at: number }
  | {
      readonly kind: "cron";
      readonly zone: Zone;
      readonly skipMissed: boolean;
      readonly overlap: "coalesce" | "parallel";
    };

/** The first time at or after `from` at which it fires. */
export function nextFire(zone: Zone, from: number): number {
  const { fires, offsetMs } = CRONS[zone];
  const first = Math.ceil(from / MINUTE_MS) * MINUTE_MS;
  for (let at = first; at < first + DAYS_AHEAD * 24 * 60 * MINUTE_MS; at += MINUTE_MS) {
    const minutes = Math.floor((at + offsetMs) / MINUTE_MS);
    if (fires(Math.floor(minutes / 60) % 24, minutes % 60)) return at;
  }
  throw new Error(`${CRONS[zone].expression} does not fire within ${DAYS_AHEAD} days`);
}

export function firedRunId(triggerId: string, fireAt: number): string {
  return `wfrun:${new Bun.CryptoHasher("sha256").update(`${triggerId}:${fireAt}`).digest("hex")}`;
}

/**
 * Follows each trigger from one fire to the next and compares every step with its schedule: which time it used
 * up, whether that made the one run it has to make, and which time comes next.
 */
export class TriggerRules {
  /** The run that each used time has to have, with a name that is the same in every build. */
  readonly runs = new Map<string, string>();
  readonly #before = new Map<string, TriggerRow>();
  readonly #fires = new Map<string, number>();
  #runsBefore: readonly RunRow[] = [];

  constructor(
    private readonly simulation: Simulation,
    /** What the user asked for, by the request that created the trigger. */
    private readonly asked: ReadonlyMap<string, Schedule>,
    private readonly maxActiveRuns: number,
  ) {}

  /** The runs that a trigger has started. */
  runsOf(triggerId: string, runs: readonly RunRow[]): readonly RunRow[] {
    return runs.filter(({ id }) => this.runs.get(id)?.startsWith(`${triggerId}@`));
  }

  observe(triggers: readonly TriggerRow[], runs: readonly RunRow[]): void {
    const origins = new Set<string>();
    for (const trigger of triggers) {
      if (origins.has(trigger.origin))
        this.#broken("one-trigger-per-request", trigger, "exists twice");
      origins.add(trigger.origin);
      const before = this.#before.get(trigger.id);
      if (before) this.#step(before, trigger, runs);
      else this.#created(trigger);
      this.#before.set(trigger.id, trigger);
    }
    this.#runsBefore = runs;
  }

  #created(trigger: TriggerRow): void {
    const schedule = this.#scheduleOf(trigger);
    const expected =
      schedule.kind === "timestamp" ? schedule.at : nextFire(schedule.zone, trigger.createdAt);
    if (trigger.nextFireAt !== expected)
      this.#broken("trigger-fires-on-time", trigger, `begins with ${at(trigger.nextFireAt)}`);
  }

  #step(before: TriggerRow, trigger: TriggerRow, runs: readonly RunRow[]): void {
    const ended = before.state !== "active";
    const same =
      before.nextFireAt === trigger.nextFireAt && before.lastFireAt === trigger.lastFireAt;
    if (ended && (!same || trigger.state !== before.state))
      this.#broken("ended-trigger-does-not-fire", trigger, `changed after it was ${before.state}`);
    if (same) return;
    if (trigger.state === "cancelled" && before.lastFireAt === trigger.lastFireAt) return;
    const point = before.nextFireAt;
    if (point === null || trigger.lastFireAt !== point)
      this.#broken("trigger-fires-on-time", trigger, `used up ${at(trigger.lastFireAt)}`);
    if (trigger.updatedAt < point)
      this.#broken("trigger-fires-on-time", trigger, `fired before ${at(point)}`);
    this.#requireNext(before, trigger, point);
    this.#requireRun(trigger, point, runs);
  }

  #requireNext(before: TriggerRow, trigger: TriggerRow, point: number): void {
    const schedule = this.#scheduleOf(trigger);
    if (trigger.state === "cancelled") return;
    const expected =
      schedule.kind === "timestamp"
        ? null
        : nextFire(schedule.zone, (schedule.skipMissed ? trigger.updatedAt : point) + 1);
    if (trigger.nextFireAt === expected) return;
    this.#broken(
      "trigger-fires-on-time",
      trigger,
      `goes from ${at(before.nextFireAt)} to ${at(trigger.nextFireAt)} instead of ${at(expected)}`,
    );
  }

  #requireRun(trigger: TriggerRow, point: number, runs: readonly RunRow[]): void {
    const runId = firedRunId(trigger.id, point);
    const others = this.runsOf(trigger.origin, this.#runsBefore).filter(unfinished);
    const schedule = this.#scheduleOf(trigger);
    const overlaps =
      schedule.kind === "cron" && schedule.overlap === "coalesce" && others.length > 0;
    const full = this.#runsBefore.filter(unfinished).length >= this.maxActiveRuns;
    const fires = (this.#fires.get(trigger.id) ?? 0) + 1;
    this.#fires.set(trigger.id, fires);
    this.runs.set(runId, `${trigger.origin}@${fires}`);
    const made = runs.some(({ id }) => id === runId);
    this.simulation.note(`${trigger.origin} used up ${at(point)}${made ? "" : " without a run"}`);
    if (made && overlaps)
      this.#broken("fire-makes-one-run", trigger, "has two runs, although they must not overlap");
    if (!made && !overlaps && !full)
      this.#broken("fire-makes-one-run", trigger, `has no run for ${at(point)}`);
  }

  #scheduleOf(trigger: TriggerRow): Schedule {
    return (
      this.asked.get(trigger.origin) ??
      this.#broken("one-trigger-per-request", trigger, "was not asked for")
    );
  }

  #broken(invariant: string, trigger: TriggerRow, what: string): never {
    return this.simulation.violation({
      invariant,
      operation: "fireClaimedTrigger",
      detail: `${trigger.origin} ${what}`,
    });
  }
}

export function unfinished({ state }: { readonly state: string }): boolean {
  return !TERMINAL.has(state);
}

function at(time: number | null): string {
  return time === null ? "nothing" : new Date(time).toISOString().slice(11, 19);
}
