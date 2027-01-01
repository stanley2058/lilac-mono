import type { Domain } from "./decisions";
import { Generation, type Simulation } from "./simulation";

/** How long the process stays down, chosen around the publication claim and the delivery lease. */
const DOWNTIMES: Domain = [0, 100, 1_000, 26_000, 29_400, 30_100, 61_000];
const PAUSES: Domain = [0, 2_000, 31_000, 61_000, 5 * 60_000];
const STALLS: Domain = ["none", ">5000", "<5000", ">35000", "<35000", ">65000", "<65000"];
const RESTART_AFTER_EXIT_MS = 1_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const CLOCK_JUMPS: Domain = [0, MINUTE_MS, -MINUTE_MS, HOUR_MS, -HOUR_MS];
/** Longer than an output stream lives, and longer than the receipt of a request. */
const SUSPENSIONS: Domain = [0, 25 * HOUR_MS, 8 * 24 * HOUR_MS];

/** How long all connections to a service can be gone at once, and how long its client then waits. */
export type Outages = {
  readonly service: string;
  readonly durations: Domain;
  readonly patienceMs: number;
};

/** Something that can end at any moment and start again, such as Core or a browser tab. */
export class SimulatedProcess {
  #generation: Generation | undefined;
  #started = 0;
  #startsAt = 0;
  crashes = 0;

  constructor(
    private readonly simulation: Simulation,
    readonly name: string,
    private readonly boot: (generation: Generation) => void,
    private readonly outages?: Outages,
  ) {}

  get generation(): Generation | undefined {
    return this.#generation;
  }

  get starts(): number {
    return this.#started;
  }

  /** Until when nothing of it can run, because it is down, stands still or is busy. */
  get blockedUntil(): number {
    return this.#generation?.blockedUntil ?? this.#startsAt;
  }

  startAfter(delay: number): void {
    if (delay > 0) this.simulation.disturb(delay);
    this.#startsAt = this.simulation.now + delay;
    this.simulation.schedule({
      id: `${this.name} starts (${this.#started + 1})`,
      at: this.#startsAt,
      owner: undefined,
      run: () => {
        this.#started += 1;
        const crash = (how: string, downtime = RESTART_AFTER_EXIT_MS): void => {
          this.crashes += 1;
          this.#end(how);
          this.startAfter(downtime);
        };
        this.#generation = new Generation(this.simulation, this.name, this.#started, crash);
        this.boot(this.#generation);
      },
    });
  }

  crashAround(event: string): void {
    if (!this.#generation) return;
    const downtime = Number(this.simulation.choose(`crash:${this.name}@${event}`, DOWNTIMES));
    if (downtime === 0) return;
    this.crashes += 1;
    this.#end("crashes");
    this.startAfter(downtime);
  }

  /** Lets the process stand still, or a part of its network. A new disturbance waits for the end of one. */
  disturbAround(event: string): void {
    this.#disturbClocks(event);
    const generation = this.#generation;
    if (!generation || generation.pausedUntil > this.simulation.now) return;
    const pause = Number(this.simulation.choose(`pause:${this.name}@${event}`, PAUSES));
    if (pause > 0) generation.pause(pause);
    const stall = String(this.simulation.choose(`stall:${this.name}@${event}`, STALLS));
    if (stall !== "none") generation.stall(stall[0] as ">" | "<", Number(stall.slice(1)));
    if (!this.outages || generation.isCutOff(this.outages.service)) return;
    const { service, durations, patienceMs } = this.outages;
    const outage = Number(this.simulation.choose(`outage:${this.name}@${event}`, durations));
    if (outage > 0) generation.cutOff(service, outage, patienceMs);
  }

  /** These happen to the host, so also while the process is down. */
  #disturbClocks(event: string): void {
    const { simulation, name } = this;
    if (simulation.includes("clock")) {
      const jump = Number(simulation.choose(`clock:${name}@${event}`, CLOCK_JUMPS));
      if (jump !== 0) {
        simulation.disturb(0);
        simulation.setClock(name, jump);
      }
    }
    if (!simulation.includes("suspend")) return;
    const suspension = Number(simulation.choose(`suspend:${name}@${event}`, SUSPENSIONS));
    if (suspension === 0) return;
    simulation.disturb(0);
    simulation.suspend(suspension);
  }

  /** The process ends itself, as Core does when its startup fails. Its supervisor starts it again. */
  exit(reason: string, after = RESTART_AFTER_EXIT_MS): void {
    // Code of a life that was cut off can still get here.
    if (!this.#generation) return;
    this.#end(`exits: ${reason}`);
    this.startAfter(after);
  }

  /** Ends the process if it runs, and starts it again. A start that is already due stays. */
  restart(after = RESTART_AFTER_EXIT_MS): void {
    if (!this.#generation) return;
    this.#end("is killed for a restart");
    this.startAfter(after);
  }

  #end(how: string): void {
    this.simulation.note(`${this.#generation?.id} ${how}`);
    this.#generation?.end();
    this.#generation = undefined;
  }

  reclaim(): void {
    this.#generation?.end();
    this.#generation = undefined;
  }
}
