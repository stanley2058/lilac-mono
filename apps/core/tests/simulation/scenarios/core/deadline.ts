import type { Generation, Simulation } from "../../engine/simulation";

/** Core has this long to change what the chat shows when nothing holds it up. */
const SHOWS_WITHIN_MS = 15_000;

/** The same for a stop, however often something disturbs one life of Core in that time. */
const STOPS_ANYWAY_WITHIN_MS = 90_000;

/** Whether an agent must have heard by now of a stop at `since`. */
export function mustHaveStopped(
  { now, disturbedUntil }: Simulation,
  core: Generation,
  since: number,
  boundMs: number,
): boolean {
  if (now > Math.max(since, disturbedUntil) + boundMs) return true;
  return now > Math.max(since, core.startedAt, core.pausedUntil) + STOPS_ANYWAY_WITHIN_MS;
}

/** Lets something be wrong for as long as Core can need to put it right. */
export class Deadlines {
  readonly #since = new Map<string, number>();

  constructor(private readonly simulation: Simulation) {}

  /** What is wrong at this moment. */
  get open(): readonly string[] {
    return [...this.#since.keys()];
  }

  /**
   * `notBefore` is when Core means to try again. What one `life` of Core does by itself it does in the end, however
   * often something disturbs it.
   */
  require(
    key: string,
    isRight: boolean,
    complain: () => void,
    notBefore = 0,
    life?: Generation,
  ): void {
    if (isRight) {
      this.#since.delete(key);
      return;
    }
    const { now, disturbedUntil } = this.simulation;
    const since = this.#since.get(key) ?? now;
    this.#since.set(key, since);
    const from = Math.max(since, notBefore);
    const isLate = life
      ? mustHaveStopped(this.simulation, life, from, SHOWS_WITHIN_MS)
      : now > Math.max(from, disturbedUntil) + SHOWS_WITHIN_MS;
    if (isLate) complain();
  }
}
