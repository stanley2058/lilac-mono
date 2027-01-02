import type { DecisionValue } from "../engine/decisions";
import { COSTLY_LOOKS } from "../engine/generation";
import type { Generation, Simulation } from "../engine/simulation";
import { RETRIES_MS } from "./redis-client";

type Disturbance = {
  readonly from: number;
  readonly until: number;
  /** The process that it holds up, or everything that uses Redis. */
  readonly process: string | undefined;
  /** How far the wall clocks of all hosts went on while nothing else did. */
  readonly slept: number;
  /** Whether a command can fail of it. ioredis hides everything else from production. */
  readonly fails: boolean;
};

/** Decisions that delay, repeat or lose something. Those of a workload, such as when a user writes, are none. */
const DELAYS = /^(?:pause|stall|outage|send|reply|late|redis-down|redis-full):/u;
const FAULTS =
  /^(?:pause|stall|outage|send|reply|late|net|unsent|crash|cut|sqlite|cpu|suspend|clock|redis-[a-z]+):/u;

/**
 * What the simulation has done to the processes, and when. With it, a check can tell a failure of production
 * from one that a fault explains.
 */
export class Disturbances {
  readonly #disturbances: Disturbance[] = [];
  #read = 0;

  constructor(
    private readonly simulation: Simulation,
    private readonly processes: () => readonly string[],
  ) {}

  /** Call it after every event, as a decision does not carry its time. */
  observe(): void {
    const { points, taken, now } = this.simulation;
    for (; this.#read < points.length; this.#read += 1) {
      const { key } = points[this.#read]!;
      const value = taken[key];
      if (value === undefined || !FAULTS.test(key)) continue;
      const ms = DELAYS.test(key) ? Number(String(value).replace(/^[<>]/u, "")) : 0;
      const turn = key.startsWith("cpu:") ? Number(value) * COSTLY_LOOKS : 0;
      this.#disturbances.push({
        from: now,
        until: now + ms + turn,
        slept: key.startsWith("suspend:") ? Number(value) : 0,
        process: this.#processOf(key),
        fails: canFail(key, value),
      });
    }
  }

  #processOf(key: string): string | undefined {
    if (key.startsWith("redis-") || key.startsWith("suspend:")) return undefined;
    // `pause:core@event`, but `send:core#2>redis.xadd(...)`.
    const name = /^[^:]+:([^@#>]+)/u.exec(key)?.[1];
    return this.processes().find((process) => process === name);
  }

  #of(name: string, since: number): Disturbance[] {
    return this.#disturbances.filter(
      ({ process, until }) => (process === undefined || process === name) && until >= since,
    );
  }

  /** Whether anything has gone wrong for this process since then. */
  hit(process: string, since: number): boolean {
    return this.#of(process, since).length > 0;
  }

  /** Whether a command of this process can have failed. */
  couldFail(generation: Generation): boolean {
    return this.#of(generation.process, generation.startedAt).some(({ fails }) => fails);
  }

  /** For how long at most all delays since then have held up what this process did. */
  heldUp(generation: Generation, since: number): number {
    return this.#of(generation.process, since).reduce(
      (total, { from, until, slept }) =>
        total + slept + Math.max(0, Math.min(until, this.simulation.now) - Math.max(from, since)),
      0,
    );
  }
}

function canFail(key: string, value: DecisionValue): boolean {
  switch (key.slice(0, key.indexOf(":"))) {
    case "net":
    case "post":
      return value !== "resent";
    case "outage":
    case "redis-down":
      return Number(value) > RETRIES_MS;
    case "redis-restart":
      return value !== "keeps all";
    default:
      return key.startsWith("redis-full:");
  }
}
