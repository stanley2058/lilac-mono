import { describe, expect, it } from "bun:test";
import { leftovers, unaskedOf } from "./scenarios/core/leftover-checks";
import type { CoreState } from "./scenarios/core/state";

const message = (id: string, files: readonly string[], text = "") => ({
  id,
  text,
  complete: true,
  files,
});

describe("unaskedOf", () => {
  it("lets a silent run leave the files that its tools have sent", () => {
    const messages = [message("reply-1", ["one.txt", "two.txt"]), message("reply-2", ["one.txt"])];
    expect(unaskedOf(messages, ["one.txt", "one.txt", "two.txt"])).toEqual([]);
  });

  it("finds a file that comes again", () => {
    const messages = [message("reply-1", ["one.txt"]), message("reply-2", ["one.txt"])];
    expect(unaskedOf(messages, ["one.txt"])).toEqual(["reply-2"]);
  });

  it("finds a text, a preview, and a file that nobody has sent", () => {
    const messages = [
      message("reply-1", ["one.txt"], "Let me see."),
      { ...message("reply-2", ["one.txt"]), complete: false },
      message("reply-3", ["other.txt"]),
      message("reply-4", [], "Let me see."),
    ];
    const ids = ["reply-1", "reply-2", "reply-3", "reply-4"];
    expect(unaskedOf(messages, ["one.txt"])).toEqual(ids);
  });
});

describe("leftovers", () => {
  const requestId = "discord:channel-1:message-1";
  const PREVIEW = { attachments: [], components: [], content: "", embeds: [], flags: 1 << 12 };
  const names = ["channel-1/message-1", "channel-1/message-2"];
  const leftAfter = (unanswered: readonly string[], joined = names, text = "", cancelled = false) =>
    leftovers({
      parameters: { channels: 1 },
      unanswered: new Set(unanswered),
      cancelled: new Set(cancelled ? [requestId] : []),
      requests: new Map(
        joined.map((name) => [
          name,
          { requestId, inputs: [name], outcome: { kind: "completed" }, texts: [] },
        ]),
      ),
      lostOutputs: new Map(),
      damaged: new Set(),
      outputsOf: () => [{ text: "" }],
      filesOf: () => [],
      chat: {
        answers: [{ id: "reply-1", requestId, text, complete: false }],
        harmed: new Set(),
        leftoversIn: () => [],
        server: new Map([["reply-1", { payload: PREVIEW }]]),
      },
    } as unknown as CoreState);

  it("finds the preview of a silent run, also when other messages joined it", () => {
    const found = ["reply-1 is left over as a preview"];
    expect(leftAfter(names.slice(0, 1), names.slice(0, 1))).toEqual(found);
    expect(leftAfter(names)).toEqual(found);
  });

  it("accepts only the final cancellation notice for a silent run that was stopped", () => {
    const found = ["reply-1 is left over as a preview"];
    expect(leftAfter(names, names, "Cancelled.", true)).toEqual([]);
    expect(leftAfter(names, names, "Cancelled.")).toEqual(found);
    expect(leftAfter(names, names, "More to come", true)).toEqual(found);
    expect(leftAfter(names, names, "", true)).toEqual(found);
  });

  it("leaves the answer to a message before the one that needs none", () => {
    expect(leftAfter(names.slice(1))).toEqual([]);
  });
});
