import { describe, expect, it } from "bun:test";
import type { Generation } from "./engine/simulation";
import { cancelChecks } from "./scenarios/core/cancel-checks";
import { requestChecks } from "./scenarios/core/request-checks";
import type { CoreState } from "./scenarios/core/state";

const core = { alive: true } as Generation;

/** What the check says of a tool that has its effect half a minute after Core has applied the cancel. */
function judge(startedAt: number): string | undefined {
  let said: string | undefined;
  const simulation = {
    now: 1_000,
    disturbedUntil: 31_000,
    violation: ({ detail }: { detail: string }) => (said = detail),
  };
  const tools: unknown[] = [];
  const cancel = { deliveryId: "cancelled", at: 1_000, core };
  const outcome = { kind: "completed", code: "active-cancel-applied" };
  const state = {
    simulation,
    model: { calls: [], tools },
    cancelled: new Map([["request", cancel]]),
    requests: new Map([
      ["request", { id: "cancelled", requestId: "request", inputs: [], outcome }],
    ]),
    core,
  };
  const checks = cancelChecks(state as unknown as CoreState);
  checks.check();
  simulation.now = 31_000;
  tools.push({ step: "tool-1", deliveryId: "cancelled", generation: core, startedAt });
  checks.check();
  return said;
}

describe("cancelChecks", () => {
  it("a menu cancel on a former reply only stops the run if the menu found a target", () => {
    const check = (notice: string) => {
      const cancelled = new Map([["request", { deliveryId: "run", at: 0, core, menu: "old" }]]);
      const state = {
        simulation: {
          now: 1_000,
          disturbedUntil: -1,
          violation: ({ detail }: { detail: string }) => {
            throw new Error(detail);
          },
        },
        model: { calls: [{ deliveryId: "run", inputs: ["input"] }], tools: [] },
        chat: { server: { interactions: { get: () => ({ notice }) } } },
        requests: new Map(),
        cancelled,
      } as unknown as CoreState;
      cancelChecks(state).check();
      return cancelled.size;
    };
    expect(check("Nothing to cancel here.")).toBe(0);
    expect(() => check("Cancel requested.")).toThrow("A model is asked for a cancelled request");
  });

  it("a delayed cancel can target the prompt through a steer, but only in the same request", () => {
    const check = (requestId: string) => {
      const prompt = { id: "p", requestId: "run", inputs: ["channel/first"], queue: "prompt" };
      const steer = { id: "s", requestId, inputs: ["channel/second"], queue: "steer" };
      const state = {
        requests: new Map([
          [prompt.id, prompt],
          [steer.id, steer],
        ]),
        cancelled: new Map(),
        cancelledEarly: new Set(["discord:channel:second"]),
        messages: new Map(),
        model: { calls: [] },
        redis: { refusals: 0 },
        simulation: {
          now: 0,
          wallOf: () => 0,
          clockReading: () => ({ offset: 0, rewound: 0 }),
          note() {},
          violation: ({ invariant }: { invariant: string }) => {
            throw new Error(invariant);
          },
        },
        rows: () => [
          { ...prompt, state: "terminal", outcome: JSON.stringify({ kind: "cancelled" }) },
          { ...steer, state: "accepted" },
        ],
      } as unknown as CoreState;
      requestChecks(state).check();
    };
    expect(() => check("run")).not.toThrow();
    expect(() => check("another")).toThrow("cancel-has-a-reason");
  });

  it("allows the late effect of a tool that Core started before it heard of the cancel", () => {
    expect(judge(1_000)).toBeUndefined();
  });

  it("refuses a tool that Core starts once it has had time to stop", () => {
    expect(judge(1_501)).toBe("tool-1 runs for a cancelled request");
  });
});
