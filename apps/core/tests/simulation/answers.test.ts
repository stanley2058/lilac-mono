import { describe, expect, it } from "bun:test";
import { missingOf } from "./scenarios/core/answers";
import { isWaitingForRequest } from "./scenarios/core/reception";
import type { CoreState, Outcome, Request } from "./scenarios/core/state";

const NAME = "channel-1/message-1";

const request = (id: string, recordedAt: number, endedAt: number, more: Partial<Request>) =>
  ({
    id,
    requestId: id,
    queue: "steer",
    inputs: [],
    names: new Set([NAME]),
    recordedAt,
    endedAt,
    outcome: { kind: "abandoned", code: "target-ended" },
    ...more,
  }) as unknown as Request;

const first = request("first", 1, 3, { inputs: [NAME] });
const second = request("second", 3, 6, { inputs: [NAME], queue: "followUp" });
const promptAt = (recordedAt: number, outcome: Outcome) =>
  request("taker", recordedAt, 9, { queue: "prompt", outcome });

const missing = (late: Request, taker: Request, notice = "") =>
  missingOf(
    {
      requests: new Map([first, second, taker].map((other) => [other.id, other])),
      cancelled: new Map(),
      unanswered: new Set(),
      damaged: new Set(),
      unreadable: new Set(),
      lostOutputs: new Set(),
      mayFail: () => false,
      chat: {
        answers: [],
        harmed: new Set(),
        server: new Map(),
        repliesTo: () => [],
        finishedFor: (id: string) => (id === "discord:channel-1:message-1" ? notice : ""),
      },
    } as unknown as CoreState,
    late,
  );

describe("missingOf", () => {
  it("lets a message that came too late twice share the fate of the run that has it at last", () => {
    const taker = promptAt(5, { kind: "cancelled" });
    expect(missing(first, taker)).toBeUndefined();
    expect(missing(second, taker)).toBeUndefined();
  });

  it("asks for the answer when that run completes, or began after the last of its requests", () => {
    const owed = `${NAME} has no complete answer`;
    expect(missing(first, promptAt(5, { kind: "completed" }))).toBe(owed);
    expect(missing(second, promptAt(5, { kind: "completed" }))).toBe(owed);
    expect(missing(first, promptAt(7, { kind: "cancelled" }))).toBe(owed);
  });

  it("takes the notice that a damaged request could not be read for the end of the ones before it", () => {
    const outcome = { kind: "abandoned", code: "intake-failed" };
    const damaged = request("taker", 6, 9, { inputs: [NAME], queue: "followUp", outcome });
    const notice = "Error: I could not process your message. Please send it again.";
    expect(missing(first, damaged, notice)).toBeUndefined();
    expect(missing(damaged, damaged, notice)).toBeUndefined();
    expect(missing(first, damaged)).toBe(`${NAME} has no complete answer`);
    expect(missing(first, promptAt(5, { kind: "completed" }), notice)).toBe(
      `${NAME} has no complete answer`,
    );
  });
});

describe("isWaitingForRequest", () => {
  type Past = { gate?: string; disturbedUntil?: number; handledAt?: number; isTold?: boolean };
  const isWaiting = (now: number, past: Past = {}) => {
    const { gate = "off", disturbedUntil = 0, handledAt = 10_000, isTold = true } = past;
    const state = {
      simulation: { now, disturbedUntil },
      chat: { gateway: { toldOf: () => (isTold ? {} : undefined) } },
      parameters: { gate },
      arrivals: new Map([["message-1", { handledAt }]]),
    } as unknown as CoreState;
    return isWaitingForRequest(state, { id: "message-1", writtenAt: 10_000 });
  };

  it("ends when the router must have made a request of the message", () => {
    expect(isWaiting(10_200)).toBe(true);
    expect(isWaiting(17_000)).toBe(false);
  });

  it("goes on while a gate decides, and begins again after a fault", () => {
    expect(isWaiting(17_000, { gate: "on" })).toBe(true);
    expect(isWaiting(47_000, { gate: "on" })).toBe(false);
    expect(isWaiting(17_000, { disturbedUntil: 12_000 })).toBe(true);
  });

  it("begins when Core hears of the message", () => {
    expect(isWaiting(40_000, { isTold: false })).toBe(true);
    expect(isWaiting(40_000, { handledAt: 38_000 })).toBe(true);
    expect(isWaiting(50_000, { handledAt: 38_000 })).toBe(false);
  });
});
