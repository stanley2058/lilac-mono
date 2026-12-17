import { describe, expect, it } from "bun:test";

import { formatThreadRef, parseThreadRef } from "../../src/surface/thread-ref";

describe("thread refs", () => {
  it("parses targets and the place a ref names in them", () => {
    const cases = {
      "native:t1": { kind: "native", id: "t1" },
      "native:t1#m1:part": { kind: "native", id: "t1", itemId: "m1:part" },
      "discord:111": { kind: "discord", id: "111" },
      "discord:111#222": { kind: "discord", id: "111", itemId: "222" },
      "discord:<#111>": { kind: "discord", id: "111" },
      "discord:#ops#222": { kind: "discord", id: "ops", itemId: "222" },
      "discord:111:222#222.s1": { kind: "discord", id: "discord:111:222", itemId: "222.s1" },
      "wfrun:subagent:a#result": { kind: "run", id: "wfrun:subagent:a", itemId: "result" },
    } as const;
    for (const [ref, parsed] of Object.entries(cases))
      expect(parseThreadRef(ref).unwrap()).toEqual(parsed);
  });

  it("rejects ids that are not refs", () => {
    for (const ref of [
      "t1",
      "111",
      "native:",
      "discord:",
      "wfrun:",
      "native:t1#",
      "native:t1:m1",
      "discord:channel:111:222",
    ])
      expect(parseThreadRef(ref).isErr()).toBe(true);
  });

  it("formats the ids surfaces return", () => {
    expect(formatThreadRef("native", "t1", "m1")).toBe("native:t1#m1");
    expect(formatThreadRef("native", "native:t1")).toBe("native:t1");
    expect(formatThreadRef("discord", "111", "222")).toBe("discord:111#222");
    expect(formatThreadRef("discord", "discord:111:222")).toBe("discord:111:222");
  });
});
