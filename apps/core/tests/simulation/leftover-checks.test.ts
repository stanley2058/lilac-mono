import { describe, expect, it } from "bun:test";
import { unaskedOf } from "./scenarios/core/leftover-checks";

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
