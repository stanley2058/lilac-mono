import { describe, expect, it } from "bun:test";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { mergeProjectedSurfaceMessages } from "@stanley2058/lilac-transcript/surface-projection-messages";
import { discordInputKeys, discordInputTime, withoutDiscordInput } from "../src/discord-input";
import { formatDiscordAttributionHeader } from "../src/request-composition/normalization";

type UserContent = Extract<StoredMessageV1, { role: "user" }>["content"];

function textOf(messageId: string, body: string) {
  return `${formatDiscordAttributionHeader({ authorId: "u", authorName: "user", messageId })}\n${body}`;
}

function user(content: UserContent): StoredMessageV1 {
  return { role: "user", content };
}

function withFile(messageId: string, body: string, uri: string) {
  return user([
    { type: "text", text: textOf(messageId, body) },
    { type: "resource", uri },
  ]);
}

const first = user(textOf("1", "first\n\nwith a second paragraph"));
const second = user(textOf("2", "second"));
const file = withFile("3", "file", "resource://r1_a");

describe("Discord messages in user input", () => {
  it("dates a merged request from its origin and leaves legacy inputs undated", () => {
    const time = Date.UTC(2026, 0, 1, 12, 0, 0, 123);
    const at = (messageId: string, messageTs: number) =>
      user(
        `${formatDiscordAttributionHeader({ authorId: "u", authorName: "user", messageId, messageTs })}\nhello`,
      );
    const merged = mergeProjectedSurfaceMessages([at("a", time - 1000), at("b", time), file]);
    expect(discordInputTime(merged, "b")).toBe(time);
    expect(discordInputTime(merged, "3")).toBeUndefined();
    expect(discordInputTime(merged, "absent")).toBeUndefined();
  });

  it("takes held messages out of a merged one, and keeps the others whole", () => {
    const merged = mergeProjectedSurfaceMessages([first, second]);
    expect(withoutDiscordInput(merged, discordInputKeys([second]))).toEqual([first]);
    expect(withoutDiscordInput(merged, discordInputKeys([first]))).toEqual([second]);
    expect(withoutDiscordInput([first, second], discordInputKeys(merged))).toEqual([]);
  });

  it("keeps each attachment with its message", () => {
    const merged = mergeProjectedSurfaceMessages([first, file, second]);
    expect(withoutDiscordInput(merged, discordInputKeys([file]))).toEqual(
      mergeProjectedSurfaceMessages([first, second]),
    );
    expect(withoutDiscordInput(merged, discordInputKeys([first, second]))).toEqual([file]);
  });

  it("does not take an edited message or another attachment for the held one", () => {
    const held = discordInputKeys([first, file]);
    const changed = [
      user(textOf("1", "first, edited")),
      withFile("3", "file", "resource://r1_b"),
      user(textOf("3", "file")),
    ];
    expect(withoutDiscordInput(changed, held)).toEqual(changed);
  });

  it.each([
    ["a reaction", { reactions: ["🎉"] }],
    ["another name of its user", { authorName: "renamed" }],
    ["an alias of its user", { userAlias: "alias" }],
  ])("takes a message for the held one that has since got %s", (_, changed) => {
    const now = (body: string) =>
      user(
        `${formatDiscordAttributionHeader({ authorId: "u", authorName: "user", messageId: "1", ...changed })}\n${body}`,
      );
    const before = user(textOf("1", "check this"));
    expect(withoutDiscordInput([now("check this")], discordInputKeys([before]))).toEqual([]);
    expect(withoutDiscordInput([before], discordInputKeys([now("check this")]))).toEqual([]);
    const edited = [now("check that")];
    expect(withoutDiscordInput(edited, discordInputKeys([before]))).toEqual(edited);
  });

  it("does not take a message for the held one that has the same text", () => {
    const other = [user(textOf("2", "check this"))];
    const held = discordInputKeys([user(textOf("1", "check this"))]);
    expect(withoutDiscordInput(other, held)).toEqual(other);
  });

  it.each([
    ["!m:fast ", ""],
    ["!cont=3 ", ""],
    ["@lilac !int ", "@lilac "],
    ["@lilac, !m:fast ", "@lilac, "],
  ])("takes a message for the held one that routing had taken %p out of", (shown, routed) => {
    const same = (body: string) =>
      withoutDiscordInput(
        [user(textOf("1", `${shown}${body}`))],
        discordInputKeys([user(textOf("1", `${routed}look at !int again`))]),
        ["lilac"],
      ).length === 0;
    expect(same("look at !int again")).toBe(true);
    expect(same("look at it again")).toBe(false);
  });

  it("takes a message for the held one that had only a directive", () => {
    const held = discordInputKeys([user(textOf("1", "").trim())]);
    expect(withoutDiscordInput([user(textOf("1", "!m:fast"))], held, ["lilac"])).toEqual([]);
  });

  it.each(["!cont=3 ", "@lilac !int ", "@lilac, !m:fast "])(
    "takes a routed message for the one in history that still has %p",
    (shown) => {
      const mention = shown.slice(0, shown.indexOf("!"));
      const held = discordInputKeys([user(textOf("1", `${shown}check this`))]);
      expect(withoutDiscordInput([user(textOf("1", `${mention}check this`))], held)).toEqual([]);
      const other = [user(textOf("1", `${mention}check that`))];
      expect(withoutDiscordInput(other, held)).toEqual(other);
    },
  );

  it("keeps an edit that adds a directive which routing does not take", () => {
    const held = discordInputKeys([user(textOf("1", "@alice check this"))]);
    const edited = [user(textOf("1", "@alice !int check this"))];
    expect(withoutDiscordInput(edited, held, ["lilac"])).toEqual(edited);
  });

  it("leaves messages alone that no Discord user wrote", () => {
    const others: StoredMessageV1[] = [
      user("plain input"),
      { role: "assistant", content: textOf("1", "first") },
    ];
    expect(discordInputKeys(others).size).toBe(0);
    expect(withoutDiscordInput(others, discordInputKeys([first]))).toEqual(others);
  });
});
