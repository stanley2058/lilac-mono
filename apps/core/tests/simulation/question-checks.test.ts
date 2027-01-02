import { describe, expect, it } from "bun:test";
import type { ModelCall } from "./models/language-model";
import { isQuestionHistory } from "./models/questions";

const call = (deliveryId: string) => ({ deliveryId }) as ModelCall;
const told = { name: "question-1", follows: "the result of the tool", call: call("asker") };
const next = { ...told, call: call("next") };
const later = { ...told, call: call("later") };
const asker = "asker";

describe("isQuestionHistory", () => {
  it("knows the answer that each later request finds where the interrupted run had it", () => {
    expect(isQuestionHistory(next, [told, next], asker)).toBe(true);
    expect(isQuestionHistory(later, [told, next, later], asker)).toBe(true);
  });

  it("takes an answer at another place for a repetition", () => {
    const moved = { ...later, follows: "the next message" };
    expect(isQuestionHistory(moved, [told, next, moved], asker)).toBe(false);
  });

  it("takes an answer that the run which asked gets again for a repetition", () => {
    const again = { ...told, call: call("asker") };
    expect(isQuestionHistory(again, [told, again], asker)).toBe(false);
  });

  it("does not hide the first delivery of an answer", () => {
    expect(isQuestionHistory(next, [], asker)).toBe(false);
  });
});
