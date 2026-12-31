import { describe, expect, it } from "bun:test";
import type { ModelCall } from "./models/language-model";
import { isLeftUnanswered } from "./scenarios/core/job-checks";

const call = (deliveryId: string) => ({ deliveryId }) as ModelCall;
const told = { jobId: "job", follows: "the result of the tool", call: call("cancelled") };
const again = { ...told, call: call("next") };
const isWithoutAnswer = ({ deliveryId }: ModelCall) => deliveryId === "cancelled";

describe("isLeftUnanswered", () => {
  it("knows news that stands where a run without an answer had it", () => {
    expect(isLeftUnanswered(again, [told, again], isWithoutAnswer)).toBe(true);
  });

  it("takes news at another place for a repetition", () => {
    const moved = { ...again, follows: "the next message" };
    expect(isLeftUnanswered(moved, [told, moved], isWithoutAnswer)).toBe(false);
  });

  it("takes news for a repetition when the run before has its answer, or had other news", () => {
    const answered = { ...told, call: call("answered") };
    const other = { ...told, jobId: "other" };
    expect(isLeftUnanswered(again, [answered, other, again], isWithoutAnswer)).toBe(false);
  });
});
