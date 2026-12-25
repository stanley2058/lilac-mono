import { expect, test } from "bun:test";
import { rewindRestrictionReason } from "../src/rewind-policy";

test("rewindRestrictionReason resolves restriction reasons and non-latest turns", () => {
  expect(rewindRestrictionReason(undefined, "turn-1")).toBeUndefined();
  expect(rewindRestrictionReason({ reason: "busy" }, "turn-1")).toBe("busy");
  expect(rewindRestrictionReason({ turnId: "turn-2" }, "turn-1")).toBe("not-latest");
  expect(rewindRestrictionReason({ turnId: "turn-2" }, "turn-2")).toBeUndefined();
});
