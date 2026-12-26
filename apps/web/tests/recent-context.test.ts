import { expect, test } from "bun:test";
import { contextCoversTurn, dmContextTarget } from "../src/components/RecentContext";

test("DM context refreshes on run boundaries and idle history changes", () => {
  const idle = { id: "direct", kind: "dm" as const, revision: 1 };
  const active = { ...idle, activeRunId: "a", revision: 2 };
  expect(dmContextTarget(active)).not.toEqual(dmContextTarget(idle));
  expect(dmContextTarget({ ...active, revision: 3 })).toEqual(dmContextTarget(active));
  expect(dmContextTarget({ ...active, activeRunId: "b" })).not.toEqual(dmContextTarget(active));
  const settled = dmContextTarget({ ...idle, revision: 4 });
  expect(settled).not.toEqual(dmContextTarget(active));
  expect(settled).not.toEqual(dmContextTarget(idle));
  expect(dmContextTarget({ id: "ordinary", revision: 1 })).toBeUndefined();
});

test("a context read from before a fast reply settled does not mark a new context", () => {
  const turn = { startedAt: 1_000, settledAt: 1_400 };
  // The last poll ran while the DM was idle, before this turn was sent.
  expect(contextCoversTurn(900, turn)).toBe(false);
  // It also ran during the turn, which had not settled yet.
  expect(contextCoversTurn(1_200, turn)).toBe(false);
  expect(contextCoversTurn(1_400, turn)).toBe(true);
  expect(contextCoversTurn(undefined, turn)).toBe(false);
  expect(contextCoversTurn(5, {})).toBe(true);
});
