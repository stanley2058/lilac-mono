import type { Domain } from "../../engine/decisions";
import type { SimulatedJobs } from "../../models/jobs";
import type { CoreState } from "./state";
import type { Users } from "./users";

/** When a user ends the request that waits for a job, counted from its start. */
const CANCELS: Domain = ["never", 0, 1_000, 10_000];

/** The people who do not wait for the job of their request. */
export class JobUsers {
  readonly #seen = new Set<string>();

  constructor(
    private readonly state: CoreState,
    private readonly jobs: SimulatedJobs,
    private readonly users: Users,
  ) {}

  /** Looks for new jobs. */
  look(): void {
    const { requests, simulation } = this.state;
    for (const { name, mode, deliveryId } of this.jobs.jobs.values()) {
      if (this.#seen.has(name)) continue;
      this.#seen.add(name);
      if (mode !== "await") continue;
      const after = simulation.choose(`cancels:${name}`, CANCELS);
      if (after === "never") continue;
      this.users.act(`does not wait for ${name}`, Number(after), (core) => {
        if (!requests.get(deliveryId)?.outcome) this.users.cancelDelivery(core, deliveryId);
      });
    }
  }
}
