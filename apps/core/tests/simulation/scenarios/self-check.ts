import { SimulatedProcess } from "../engine/process";
import type { Scenario } from "../engine/run-case";
import type { Generation } from "../engine/simulation";

/**
 * Exercises the campaign runner, not Lilac. The peer loses its counter when an answer is lost, a few cases never
 * return control, and a few end their host process.
 */
export function selfCheck(name: string, fixture: "working" | "broken"): Scenario {
  return {
    name,
    limits: { events: 500, eventsPerInstant: 100, virtualMs: 10 * 60_000 },
    recoveryMs: 120_000,
    rates: { crash: [0.05], net: [0.05], send: [0.1], reply: [0.1] },
    exhaustive: [{ mode: "work" }],
    parameters(random) {
      if (fixture === "broken") return { mode: "work" };
      const draw = random();
      if (draw < 0.008) return { mode: "hang" };
      return { mode: draw < 0.03 ? "exit" : "work" };
    },
    simpler: () => [],
    create({ simulation, parameters }) {
      const calls = 5;
      let done = 0;
      let lost = false;
      const boot = (generation: Generation): void => {
        if (parameters.mode === "hang") for (;;);
        if (parameters.mode === "exit") process.exit(7);
        generation.task("work", async () => {
          while (done < calls) {
            await generation
              .call("peer", "count", () => 1)
              .then(
                () => {
                  done += 1;
                },
                () => {
                  lost = true;
                },
              );
          }
        });
      };
      const service = new SimulatedProcess(simulation, "core", boot);
      service.startAfter(0);
      return Promise.resolve({
        processes: [service],
        submitted: true,
        afterFaults() {},
        check() {
          if (!lost && fixture === "working") return;
          simulation.violation({
            invariant: fixture === "broken" ? "always-fails" : "no-answer-is-lost",
            operation: "count",
            detail: `Counted ${done} of ${calls}`,
          });
        },
        outstanding: () => (done >= calls ? [] : ["count"]),
        probe() {},
        close() {},
      });
    },
  };
}
