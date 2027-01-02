import { describe, expect, it } from "bun:test";
import type { Generation, Simulation } from "./engine/simulation";
import { Deadlines } from "./scenarios/core/deadline";
import type { RunRequest } from "./scenarios/core/state";
import { modelChangeFor } from "./scenarios/core/subagent-look-checks";
import { steerDelivery, subagentsStopFrom } from "./scenarios/core/subagent-checks";

describe("subagentsStopFrom", () => {
  it("gives Core another minute once the database has refused to cancel them", () => {
    expect(subagentsStopFrom(1_000, 5_000, ["workflow.db BEGIN"])).toBe(65_000);
    expect(subagentsStopFrom(5_000, 1_000, ["workflow.db BEGIN"])).toBe(65_000);
  });

  it("is the end of the parent after any other trouble", () => {
    expect(subagentsStopFrom(1_000, 5_000, [])).toBe(1_000);
    expect(subagentsStopFrom(1_000, 5_000, ["request-delivery.db BEGIN"])).toBe(1_000);
  });
});

describe("Deadlines", () => {
  /** When something that is wrong from the start is late, while a fault comes every second. */
  const lateAt = (notBefore: number, life?: Generation): number | undefined => {
    const clock = { now: 0, disturbedUntil: 0 };
    const deadlines = new Deadlines(clock as Simulation);
    let late: number | undefined;
    for (; clock.now <= 300_000 && late === undefined; clock.now += 1_000) {
      clock.disturbedUntil = clock.now;
      deadlines.require("child", false, () => (late = clock.now), notBefore, life);
    }
    return late;
  };
  const life = { startedAt: 0, pausedUntil: 0 } as Generation;

  it("ends in one life of Core however often a fault comes", () => {
    expect(lateAt(0)).toBeUndefined();
    expect(lateAt(0, life)).toBe(91_000);
  });

  it("does not begin before Core means to try again", () => {
    expect(lateAt(60_000, life)).toBe(151_000);
  });
});

describe("steerDelivery", () => {
  const note = { name: "note-1", deliveryId: "sender" };
  const request = (id: string, channel: string, name: string): RunRequest => ({
    id,
    channel,
    requestId: id,
    texts: [`${name} has work`],
    queue: "steer",
    inputs: [],
    endedAt: undefined,
    endedOn: undefined,
    outcome: undefined,
  });
  const sender = request("sender", "parent", "other");
  const other = request("later", "child", "note-10");
  const steer = request("lost", "child", note.name);
  const state = (input: RunRequest, pending: RunRequest) => ({
    requests: new Map([sender, other, input].map((item) => [item.id, item])),
    rows: () => [
      { id: pending.id, requestId: pending.requestId, state: "prepared" as const, streamId: null },
    ],
  });

  it("waits only for the matching prepared steer at startup", () => {
    expect(steerDelivery(state(steer, steer), [], note)).toBe("pending");
    expect(steerDelivery(state(steer, other), [], note)).toBe("check child");
  });

  it("checks the first opportunity of the sender for the loss of this exact input", () => {
    const damaged = state(
      { ...steer, endedAt: 5, outcome: { kind: "failed", code: "record-damaged" } },
      other,
    );
    const call = { deliveryId: sender.id, startedAt: 6, texts: ["later has no confirmed result"] };
    const told = { ...call, texts: ["lost has no confirmed result"] };
    expect(steerDelivery(damaged, [{ ...call, deliveryId: steer.id }], note)).toBe("pending");
    expect(steerDelivery(damaged, [call, told], note)).toBe("parent unaware");
    expect(steerDelivery(damaged, [told], note)).toBe("parent told");
    expect(steerDelivery(damaged, [{ ...told, startedAt: 5 }, call], note)).toBe("parent told");
  });
});

it("keeps a later model choice on its own branch when an earlier run starts last", () => {
  const runs = [
    { id: "initial", name: "child-3", request: "late" },
    { id: "change", name: "note-1", request: "first" },
    { id: "follow", name: "note-2", request: "second" },
  ];
  const orders = new Map([
    ["child-3", { runId: undefined }],
    ["note-1", { runId: "initial", hasNewModel: true }],
    ["note-2", { runId: "change" }],
  ]);
  expect(modelChangeFor("first", runs, orders)).toBe("note-1");
  expect(modelChangeFor("second", runs, orders)).toBe("note-1");
  expect(modelChangeFor("late", runs, orders)).toBeUndefined();
});
