import type { Domain } from "../../engine/decisions";
import type { Simulation } from "../../engine/simulation";

const MINUTE_MS = 60_000;
/** Somebody sets the clock of the host, or it follows a time server after a long drift. */
const JUMPS: Domain = [0, MINUTE_MS, -MINUTE_MS, 60 * MINUTE_MS];
const MOST_JUMPS = 2;

/** The clock of the host that Core and Redis share. */
export class HostClock {
  #jumps = 0;

  constructor(
    private readonly simulation: Simulation,
    private readonly canJump: boolean,
  ) {}

  /** The scenario asks this after each event, as it asks for crashes. */
  disturbAround(event: string): void {
    const { simulation } = this;
    if (!this.canJump || this.#jumps === MOST_JUMPS) return;
    const jump = Number(simulation.choose(`jump:core@${event}`, JUMPS));
    if (jump === 0) return;
    this.#jumps += 1;
    // What waits for a time of the clock waits longer after a jump back.
    simulation.disturb(Math.max(0, -jump));
    for (const host of ["core", "redis"]) simulation.setClock(host, jump);
  }
}
