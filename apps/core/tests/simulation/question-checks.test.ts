import { describe, expect, it } from "bun:test";
import type { ModelCall } from "./models/language-model";
import { isLeftByCancelledRun } from "./scenarios/core/question-checks";

const call = (deliveryId: string) => ({ deliveryId }) as ModelCall;
const told = { name: "question-1", follows: "the result of the tool", call: call("asker") };
const next = { ...told, call: call("next") };
const later = { ...told, call: call("later") };
const cancelled = { deliveryId: "asker", isCancelled: true };

describe("isLeftByCancelledRun", () => {
  it("knows the answer that each later request finds where the cancelled run had it", () => {
    expect(isLeftByCancelledRun(next, [told, next], cancelled)).toBe(true);
    expect(isLeftByCancelledRun(later, [told, next, later], cancelled)).toBe(true);
  });

  it("takes an answer at another place for a repetition", () => {
    const moved = { ...later, follows: "the next message" };
    expect(isLeftByCancelledRun(moved, [told, next, moved], cancelled)).toBe(false);
  });

  it("takes an answer that the run which asked gets again for a repetition", () => {
    const again = { ...told, call: call("asker") };
    expect(isLeftByCancelledRun(again, [told, again], cancelled)).toBe(false);
  });

  it("takes an answer for a repetition when the run that asked was not cancelled", () => {
    const completed = { ...cancelled, isCancelled: false };
    expect(isLeftByCancelledRun(later, [told, next, later], completed)).toBe(false);
  });
});
