import { describe, expect, it } from "bun:test";
import { missingOf } from "./scenarios/core/answers";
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

const missing = (late: Request, taker: Request) =>
  missingOf(
    {
      requests: new Map([first, second, taker].map((other) => [other.id, other])),
      cancelled: new Map(),
      unanswered: new Set(),
      damaged: new Set(),
      unreadable: new Set(),
      lostOutputs: new Map(),
      mayFail: () => false,
      chat: { answers: [], harmed: new Set(), server: new Map(), repliesTo: () => [] },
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
});
