import { describe, expect, it } from "bun:test";

import { splitByDiscordWindowOldestToNewest } from "../src/merge-window";

describe("discord merge window", () => {
  it("splits groups by author and group-start window", () => {
    const minuteMs = 60_000;
    const groups = splitByDiscordWindowOldestToNewest([
      { authorId: "u", ts: 47 * minuteMs, id: "a" },
      { authorId: "u", ts: 50 * minuteMs, id: "b" },
      { authorId: "u", ts: 55 * minuteMs, id: "c" },
      { authorId: "v", ts: 56 * minuteMs, id: "d" },
    ]);

    expect(groups.map((g) => g.map((m) => m.id))).toEqual([["a", "b"], ["c"], ["d"]]);
  });

  it("forces a hard break when a reply-targeted message starts a block", () => {
    const minuteMs = 60_000;
    const groups = splitByDiscordWindowOldestToNewest([
      { authorId: "u", ts: 0, id: "a" },
      { authorId: "u", ts: 1 * minuteMs, id: "b", hardBreakBefore: true },
      { authorId: "u", ts: 2 * minuteMs, id: "c" },
    ]);

    expect(groups.map((g) => g.map((m) => m.id))).toEqual([["a"], ["b", "c"]]);
  });
});
