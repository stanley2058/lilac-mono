import type { Simulation } from "../../engine/simulation";

/** The time of the host on which the runners and their commands live. It goes on when Core ends. */
export class Clock {
  constructor(private readonly simulation: Simulation) {}

  after(what: string, ms: number, run: () => void): () => void {
    return this.simulation.schedule({
      id: this.simulation.uniqueId(what),
      at: this.simulation.now + ms,
      owner: undefined,
      run,
    });
  }
}
