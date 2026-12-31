import type { Generation, Simulation } from "../../engine/simulation";
import type { SandboxFaults } from "../../models/workflow-sandbox-faults";
import { KNOWN_FAULTS } from "./known-faults";
import { isOpen, type WorkflowTables } from "./tables";

/** From the end of a run until its program must be gone, and the other way round. */
const LAG_MS = 10_000;
/** The same while faults can hold up what the engine says about the last step first. */
const DISTURBED_LAG_MS = 200_000;

/** Whether the claim of a run is from a time that the clock has not reached again since somebody set it back. */
function isHeldByItsClaim(core: Generation, claimedAt: number | null): boolean {
  if (!KNOWN_FAULTS.has("clock-set-back-holds-a-claim")) return false;
  return (claimedAt ?? 0) > core.wallNow();
}

/** Compares the programs that an engine has started with the runs that it has claimed. */
export class ProgramRules {
  readonly #since = new Map<string, { readonly core: Generation; readonly at: number }>();

  constructor(
    private readonly input: {
      readonly simulation: Simulation;
      readonly sandboxes: SandboxFaults;
      readonly tables: WorkflowTables;
      readonly nameOf: (runId: string) => string;
    },
  ) {}

  /** Returns whether only a restart can still help a run. */
  require(core: Generation, undisturbedSince: number | undefined): boolean {
    const { simulation, sandboxes, tables, nameOf } = this.input;
    const began = core.wallNow() - core.uptime();
    const running = tables.runs().filter(({ state }) => state === "running");
    const programs = sandboxes.countIn(core);
    const lasts = (what: string, holds: boolean): boolean =>
      this.#lasts(what, holds, core, undisturbedSince);
    if (lasts("programs without a run", programs > running.length))
      simulation.violation({
        invariant: "ended-run-has-no-program",
        operation: "performTermination",
        detail: `${programs} programs still run for ${running.length} runs`,
      });
    // The engine waits for the open steps of a program that has died.
    const alone = running
      .filter(({ claimedAt }) => (claimedAt ?? 0) >= began)
      .filter(({ id }) => !tables.stepsOf(id).some(isOpen))
      .filter(({ claimedAt }) => !isHeldByItsClaim(core, claimedAt));
    if (!lasts("runs without a program", alone.length > programs)) return false;
    if (!sandboxes.refusedIn(core) || !KNOWN_FAULTS.has("unstarted-run-stays"))
      simulation.violation({
        invariant: "run-has-a-program",
        operation: "claimAndLaunch",
        detail: `${programs} programs run for ${alone.map(({ id }) => nameOf(id)).join(", ")}`,
      });
    simulation.note("excuses unstarted-run-stays with a restart");
    return true;
  }

  /** One program that does not start must not keep Core from starting. */
  requireStartup(core: Generation, reason: string): void {
    const { simulation, sandboxes } = this.input;
    if (!sandboxes.refusedIn(core)) return;
    if (!KNOWN_FAULTS.has("unstarted-run-stays"))
      simulation.violation({
        invariant: "run-has-a-program",
        operation: "claimAndLaunch",
        detail: `Core does not start: ${reason}`,
      });
    simulation.note("excuses unstarted-run-stays with a failed startup");
  }

  /** Whether it has held for longer than the engine can need. */
  #lasts(
    what: string,
    holds: boolean,
    core: Generation,
    undisturbedSince: number | undefined,
  ): boolean {
    const { now } = this.input.simulation;
    const known = this.#since.get(what);
    if (!holds) this.#since.delete(what);
    else if (known?.core !== core) this.#since.set(what, { core, at: now });
    if (!holds || known?.core !== core) return false;
    const disturbedFor = now - Math.max(known.at, core.pausedUntil);
    const quietFor = now - Math.max(known.at, undisturbedSince ?? Infinity);
    return disturbedFor > DISTURBED_LAG_MS || quietFor > LAG_MS;
  }
}
