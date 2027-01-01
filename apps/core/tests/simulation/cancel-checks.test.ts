import { describe, expect, it } from "bun:test";
import type { Generation } from "./engine/simulation";
import { cancelChecks } from "./scenarios/core/cancel-checks";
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
  it("allows the late effect of a tool that Core started before it heard of the cancel", () => {
    expect(judge(1_000)).toBeUndefined();
  });

  it("refuses a tool that Core starts once it has had time to stop", () => {
    expect(judge(1_501)).toBe("tool-1 runs for a cancelled request");
  });
});
