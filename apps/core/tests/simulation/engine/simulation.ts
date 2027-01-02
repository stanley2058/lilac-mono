import type { Chooser, Decisions, DecisionValue, Domain } from "./decisions";
import { LifeEnded, RANDOM_VARIANT, type Generation } from "./generation";
import { hostSleep, hostTurn, running } from "./globals";
import { filesBusy } from "./host-files";

export {
  Generation,
  LifeEnded,
  simulatedUuid,
  type Answer,
  type Exchange,
  type ExchangeOptions,
} from "./generation";

/** 2027-01-01T00:00:00Z. Persisted timestamps must be plausible, and the same in every run. */
const EPOCH_MS = 1_798_761_600_000;

const VARIANTS = Array.from({ length: 4_096 }, (_, index) => index) as unknown as Domain;
/** How far the clocks of two hosts that both follow NTP can be apart. */
const SKEWS: Domain = [0, 40, -40, 2_000, -2_000];

export type ClockReading = { readonly offset: number; readonly rewound: number };

export type Violation = {
  readonly invariant: string;
  readonly operation: string;
  readonly detail: string;
};

export type DecisionPoint = { readonly key: string; readonly domain: Domain };

export type Limits = {
  readonly events: number;
  readonly eventsPerInstant: number;
  readonly virtualMs: number;
};

type SimulationEvent = {
  readonly id: string;
  at: number;
  readonly priority: number;
  readonly sequence: number;
  readonly owner: Generation | undefined;
  /** The direction of a connection that it arrives over. */
  readonly channel?: string;
  /** A timer of the process, which the host of the process runs. Everything else reaches it from outside. */
  readonly isTimer?: boolean;
  /** A step of a poll that has found nothing. No check can see it. */
  readonly isIdle?: boolean;
  /** What a process is late with goes before what comes only then. */
  late?: Lateness;
  readonly run: () => void;
};

/** Where an event goes among all that a process could not do while it was busy or stood still. */
export type Lateness = {
  readonly group: number;
  /** When it should have happened. */
  readonly due: number;
  /** The process runs the timers together that were due at this moment, before it looks at anything else. */
  readonly timersUntil?: number;
};

/** Thrown to end a case. It never travels through application code as a simulated failure. */
export class SimulationStopped extends Error {
  constructor(
    readonly outcome:
      | { readonly kind: "violation"; readonly violation: Violation }
      | {
          readonly kind: "exhausted" | "defect";
          readonly detail: string;
        },
  ) {
    super(outcome.kind === "violation" ? outcome.violation.detail : outcome.detail);
  }
}

export class Simulation {
  now = 0;
  /** When the last fault that was injected has passed. */
  disturbedUntil = Number.NEGATIVE_INFINITY;
  /** The same by connection. A fault that is not limited to one has an empty name. */
  readonly #disturbed = new Map<string, number>();
  readonly trace: string[] = [];
  readonly points: DecisionPoint[] = [];
  readonly taken: Record<string, DecisionValue> = {};
  readonly #events: SimulationEvent[] = [];
  readonly #identities = new Map<string, number>();
  readonly #asked = new Set<string>();
  #sequence = 0;
  /** How long all hosts were suspended, which only their wall clocks show. */
  #suspended = 0;
  #executed = 0;
  #atInstant = 0;
  #faults = true;
  /** The event that runs, or the last one. */
  event = "the start";
  /** While a timer runs, until when those were due that run together with it. */
  timersUntil: number | undefined;
  readonly #kinds = new Map<string, boolean>();
  #variant: number | undefined;
  #view: object | undefined;
  /** Counts what a check can see. */
  #changes = 0;
  /** Whether a store can have changed since `moment` last asked them. */
  #canHaveChanged = true;
  #lookedAt = Number.NEGATIVE_INFINITY;
  readonly #stores: Array<() => boolean> = [];
  /** A life ended and its callbacks may still be unwinding. */
  #cut = false;
  /** How far the wall clock of a host is off. */
  readonly #clocks = new Map<string, ClockReading>();
  /** How often a wall clock was changed. A period that spans a change has no known length on that clock. */
  clockChanges = 0;
  /** The calls that never left their process, because the connection broke before them. */
  readonly unsentCalls: string[] = [];
  /** The messages of the errors that databases have given, for work that fails with one of them. */
  readonly databaseErrors = new Set<string>();
  #stopped: SimulationStopped | undefined;

  constructor(
    private readonly chooser: Chooser,
    private readonly limits: Limits,
  ) {}

  get executed(): number {
    return this.#executed;
  }

  get idle(): boolean {
    return this.#events.length === 0;
  }

  get wallNow(): number {
    return EPOCH_MS + this.now + this.#suspended;
  }

  /** The wall clock of one host. */
  wallOf(host: string): number {
    return this.wallNow + (this.#clocks.get(host)?.offset ?? 0);
  }

  /** Offset from elapsed time and total backward corrections, including those later undone. */
  clockReading(host: string): ClockReading {
    return {
      offset: this.wallOf(host) - this.now,
      rewound: this.#clocks.get(host)?.rewound ?? 0,
    };
  }

  /** Sets the wall clock of one host forward or back. What waits for a time that has passed since goes on. */
  setClock(host: string, ms: number): void {
    const previous = this.#clocks.get(host);
    this.#clocks.set(host, {
      offset: (previous?.offset ?? 0) + ms,
      rewound: (previous?.rewound ?? 0) + Math.max(0, -ms),
    });
    this.clockChanges += 1;
    this.note(`the clock of ${host} jumps by ${ms} ms`);
  }

  /** Lets the clock of a host differ from the others from the start. */
  skewClock(host: string): void {
    if (!this.includes("skew")) return;
    const skew = Number(this.choose(`skew:${host}`, SKEWS));
    if (skew !== 0) this.setClock(host, skew);
  }

  /** All hosts sleep, as a laptop does. Wall clocks go on, and neither timers nor messages do. */
  suspend(ms: number): void {
    this.#suspended += ms;
    this.note(`everything is suspended for ${ms} ms`);
  }

  /** What makes the random numbers and IDs of this case differ from those of another. */
  get variant(): number {
    this.#variant ??= this.includes("random") ? Number(this.choose(RANDOM_VARIANT, VARIANTS)) : 0;
    return this.#variant;
  }

  /** Whether a kind of decision that comes up very often is worth a question. */
  includes(kind: string): boolean {
    return this.#faults && this.varies(kind);
  }

  /** Like `includes`, but also after the faults have stopped, while what was chosen before may go on. */
  varies(kind: string): boolean {
    const known = this.#kinds.get(kind);
    if (known !== undefined) return known;
    const included = this.chooser.includes(kind);
    this.#kinds.set(kind, included);
    return included;
  }

  /** Lets `look` read stored state that stays the same meanwhile, because no code of a life runs beside it. */
  observe<T>(look: () => T): T {
    this.#view = {};
    try {
      return look();
    } finally {
      this.#view = undefined;
    }
  }

  /** While it is the same object, no database has changed. Undefined when nobody can say so. */
  get view(): object | undefined {
    return this.#view;
  }

  /** Code of a life runs or its resources close, also when a check acts for a user. Both can change a database. */
  lifeActs(): void {
    this.#view = undefined;
    this.#canHaveChanged = true;
  }

  /** `hasChanged` tells whether a store has changed since it was asked the last time. */
  watch(hasChanged: () => boolean): void {
    this.#stores.push(hasChanged);
  }

  /** Something that a check can read is different now. */
  changed(): void {
    this.#changes += 1;
  }

  /** The same number until time passes or something changes that a check can read. */
  get moment(): number {
    if (!this.#canHaveChanged) return this.#changes;
    this.#canHaveChanged = false;
    // Each store counts from the last time it was asked, so none may be left out.
    const changed = this.#stores.filter((hasChanged) => hasChanged());
    if (changed.length > 0 || this.now !== this.#lookedAt) this.changed();
    this.#lookedAt = this.now;
    return this.#changes;
  }

  /** The rest of the event belongs to a life that is over. */
  lifeWasCut(): void {
    this.#cut = true;
  }

  get faultsStopped(): boolean {
    return !this.#faults;
  }

  /**
   * Later decisions are neutral, and a file works again. What else was already chosen, such as a long delay,
   * still happens.
   */
  stopFaults(): void {
    this.#faults = false;
    this.note("faults stop");
  }

  choose(key: string, domain: Domain): DecisionValue {
    if (!this.#faults) return domain[0];
    if (this.#asked.has(key)) this.defect(`${key} is decided twice, so a replay cannot repeat it`);
    this.#asked.add(key);
    // Other parameters can offer less than when the decision was recorded.
    const chosen = this.chooser.choose(key, domain);
    const value = domain.includes(chosen) ? chosen : domain[0];
    this.points.push({ key, domain });
    if (value !== domain[0]) this.taken[key] = value;
    return value;
  }

  /** A fault begins now and lasts for `ms`. Name the connection when it holds up nothing else. */
  disturb(ms: number, connection = ""): void {
    this.changed();
    const until = this.now + ms;
    this.disturbedUntil = Math.max(this.disturbedUntil, until);
    this.#disturbed.set(connection, Math.max(this.#disturbed.get(connection) ?? until, until));
  }

  /** Until when a fault can have held up what goes over this connection. */
  disturbedUntilOn(connection: string): number {
    const ends = ["", connection].map((name) => this.#disturbed.get(name));
    return Math.max(...ends.map((until) => until ?? Number.NEGATIVE_INFINITY));
  }

  uniqueId(base: string): string {
    const count = (this.#identities.get(base) ?? 0) + 1;
    this.#identities.set(base, count);
    return count === 1 ? base : `${base}~${count}`;
  }

  /** Whatever happens leaves a line, and only that of an idle poll is no change. */
  note(line: string, isIdle = false): void {
    this.trace.push(`${this.now} ${line}`);
    if (!isIdle) this.changed();
  }

  schedule(
    event: Omit<SimulationEvent, "sequence" | "priority"> & { priority?: number },
  ): () => void {
    this.#sequence += 1;
    const scheduled = { priority: 0, ...event, sequence: this.#sequence };
    this.#events.push(scheduled);
    return () => {
      const index = this.#events.indexOf(scheduled);
      if (index >= 0) this.#events.splice(index, 1);
    };
  }

  violation(violation: Violation): never {
    throw this.#stop({ kind: "violation", violation });
  }

  defect(detail: string): never {
    throw this.#stop({ kind: "defect", detail });
  }

  /** Records a defect without throwing into the code that caused it. */
  report(detail: string): void {
    this.#stop({ kind: "defect", detail });
  }

  /** Application code may catch what is thrown at it, so the driver checks this after every event. */
  #stop(outcome: SimulationStopped["outcome"]): Error {
    // What the work of a life that was cut off finds wrong is the end of that life.
    const generation = running.getStore();
    if (generation?.fading) return new LifeEnded(generation.id);
    this.#stopped ??= new SimulationStopped(outcome);
    return this.#stopped;
  }

  rejected(task: string, error: unknown): void {
    if (error instanceof SimulationStopped || this.#cut) return;
    this.report(
      `${task} rejected: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
  }

  #next(): SimulationEvent | undefined {
    for (;;) {
      const event = this.#earliest();
      const until = event?.owner?.alive ? event.owner.blockedUntil : 0;
      if (!event || until <= event.at) return event;
      event.late = event.owner!.lateness(event.late?.due ?? event.at, event.isTimer === true);
      event.at = until;
      this.#events.push(event);
    }
  }

  #earliest(): SimulationEvent | undefined {
    let best: SimulationEvent | undefined;
    for (const event of this.#events) {
      if (best && !precedes(event, best)) continue;
      best = event;
    }
    // A pause moves arrivals to its end, where their priorities must not change the order of a connection.
    for (const event of this.#events) {
      if (!best?.channel || event.channel !== best.channel || event.at !== best.at) continue;
      if (event.sequence < best.sequence) best = event;
    }
    if (best) this.#events.splice(this.#events.indexOf(best), 1);
    return best;
  }

  /** Runs one event and all work that it makes ready. Returns the event, or undefined when none is left. */
  async step(generations: Iterable<Generation>): Promise<string | undefined> {
    // The driver can kill a process between events. Its callbacks still belong to the previous clock tick.
    if (this.#cut) await this.settle([]);
    const event = this.#next();
    if (!event) return undefined;
    this.#atInstant = event.at === this.now ? this.#atInstant + 1 : 1;
    this.now = event.at;
    this.#executed += 1;
    this.#canHaveChanged = true;
    this.event = event.id;
    this.timersUntil = event.isTimer ? (event.late?.timersUntil ?? event.at) : undefined;
    if (event.owner && !event.owner.alive) {
      this.note(`${event.id} dropped, its instance has ended`, true);
      return event.id;
    }
    this.note(event.id, event.isIdle);
    this.#run(event);
    await this.settle(generations);
    this.#requireBudget();
    return event.id;
  }

  #run({ id, owner, run }: SimulationEvent): void {
    if (!owner) return run();
    try {
      running.run(owner, run);
    } catch (error) {
      if (!owner.fading && !owner.canEndWith(error)) throw error;
      owner.uncaught(id, error);
    }
  }

  isStop(error: unknown): boolean {
    return error instanceof SimulationStopped;
  }

  async settle(generations: Iterable<Generation>): Promise<void> {
    do await hostTurn();
    while (filesBusy());
    // The host reports what a life that was cut off left unhandled in a turn of its own.
    if (this.#cut) await hostTurn();
    this.#cut = false;
    if (this.#stopped) throw this.#stopped;
    for (const generation of generations) {
      if (generation.stalled.length === 0) continue;
      const before = generation.stalled.join(", ");
      // test-wait-justification: tells a missing wakeup from host work that nothing reported to the driver
      await hostSleep(20);
      if (generation.stalled.length > 0 && generation.stalled.join(", ") === before) {
        this.violation({
          invariant: "progress",
          operation: before,
          detail: `${before} waits, but nothing that could wake it is outstanding`,
        });
      }
      this.defect(`${before} waited for a host operation that the simulation does not control`);
    }
  }

  #requireBudget(): void {
    const { events, eventsPerInstant, virtualMs } = this.limits;
    const last = this.trace.slice(-3).join(" | ");
    if (this.#atInstant > eventsPerInstant) {
      throw this.#stop({ kind: "exhausted", detail: `too many events at one instant: ${last}` });
    }
    if (this.#executed > events)
      throw this.#stop({ kind: "exhausted", detail: `too many events: ${last}` });
    if (this.now > virtualMs)
      throw this.#stop({ kind: "exhausted", detail: `too much time: ${last}` });
  }
}

const IN_TIME = 3;

/** The host runs timers by the time at which they are due. Arrivals keep the order in which they were sent. */
function dueOf(event: SimulationEvent): number {
  return event.isTimer ? (event.late?.due ?? event.at) : event.at;
}

function precedes(a: SimulationEvent, b: SimulationEvent): boolean {
  if (a.at !== b.at) return a.at < b.at;
  const [lateA, lateB] = [a.late?.group ?? IN_TIME, b.late?.group ?? IN_TIME];
  if (lateA !== lateB) return lateA < lateB;
  if (a.priority !== b.priority) return a.priority < b.priority;
  const [dueA, dueB] = [dueOf(a), dueOf(b)];
  if (dueA !== dueB) return dueA < dueB;
  return a.sequence < b.sequence;
}

export type { Decisions };
