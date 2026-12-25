import { describe, expect, it } from "bun:test";
import { completeMarkdown } from "../../src/output/token-complete";

// Intentionally copied/adapted from ref/js-llmcord.
// Keep these tests to prevent regressions in markdown completion / streaming behavior.
const ZWSP = "\u200b";

describe("completeMarkdown", () => {
  it("should close multiple open tags", () => {
    expect(completeMarkdown("*italic and **bold")).toBe("*italic and **bold***");
  });

  it("should not add closing * for asterisks inside inline code", () => {
    const input = "Use `response.*` pattern";
    expect(completeMarkdown(input)).toBe(input);
  });

  it("should not add closing * for asterisks inside code fences", () => {
    const input = "```js\nconst x = 5 * 2;\n```";
    expect(completeMarkdown(input)).toBe(input);
  });

  it("should still close unclosed italic outside code blocks", () => {
    const input = "*italic with `code*` inside";
    expect(completeMarkdown(input)).toBe("*italic with `code*` inside*");
  });

  it("should handle mixed code and formatting", () => {
    const input = "**bold** and `code with *` here";
    expect(completeMarkdown(input)).toBe(input);
  });

  it("should handle multiple code blocks with asterisks", () => {
    const input = "First `a*b` then `c*d` end";
    expect(completeMarkdown(input)).toBe(input);
  });

  it("should close unclosed inline code without adding extra *", () => {
    const input = "`response.*";
    expect(completeMarkdown(input)).toBe("`response.*`");
  });

  it("should handle unclosed code with asterisks and spaces", () => {
    const input = "`a * b";
    expect(completeMarkdown(input)).toBe("`a * b`");
  });

  it("should close unclosed code fence with asterisks", () => {
    const input = "```js\nconst x = 5 *";
    expect(completeMarkdown(input)).toBe("```js\nconst x = 5 *\n```");
  });

  it("should close dangling tags", () => {
    expect(completeMarkdown("*hi")).toBe("*hi*");
  });

  it("should close unclosed code fences", () => {
    const input = "text\n```javascript\nconsole.log(1)\n";
    expect(completeMarkdown(input)).toBe("text\n```javascript\nconsole.log(1)\n```");
  });

  it("should close fences even without trailing newline", () => {
    const input = "text\n```js\nconsole.log(1)";
    expect(completeMarkdown(input)).toBe("text\n```js\nconsole.log(1)\n```");
  });

  it("should neutralize nested fences inside four-backtick source fences", () => {
    const input = "````txt\n```txt\n****\n```\n````";
    expect(completeMarkdown(input)).toBe(
      `\`\`\`txt\n\`${ZWSP}\`\`txt\n****\n\`${ZWSP}\`\`\n\`\`\``,
    );
  });

  it("should neutralize nested fences inside markdown fences", () => {
    const input = [
      "```md",
      "**Short title when useful**",
      "",
      "```ts",
      "code stays native and readable",
      "```",
      "",
      "Lilac",
      "```",
    ].join("\n");

    expect(completeMarkdown(input)).toBe(
      [
        "```md",
        "**Short title when useful**",
        "",
        `\`${ZWSP}\`\`ts`,
        "code stays native and readable",
        `\`${ZWSP}\`\``,
        "",
        "Lilac",
        "```",
      ].join("\n"),
    );
  });

  it("should preserve newlines after closed code fences", () => {
    const input = "```yaml\nconfigVersion: 1\n```\nThen continue.";
    expect(completeMarkdown(input)).toBe(input);
  });
});
