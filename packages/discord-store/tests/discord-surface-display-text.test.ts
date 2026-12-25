import { describe, expect, it } from "bun:test";

import { normalizeDiscordRaw } from "../src/discord-raw-normalizer";
import { getDiscordSurfaceText } from "../src/discord-surface-display-text";

describe("discord-surface-display-text", () => {
  it("builds the text of a raw message from its content and embeds", () => {
    const text = getDiscordSurfaceText(
      normalizeDiscordRaw({
        content: "normal-text",
        embeds: [
          {
            title: "embed-title",
            description: "embed-description",
            fields: [{ name: "field-1", value: "value-1" }],
            image: { url: "https://example.com/image.png" },
            footer: { text: "embed-footer" },
          },
        ],
      }),
    );

    expect(text).toBe(
      [
        "normal-text",
        "embed-title",
        "embed-description",
        "field-1: value-1",
        "https://example.com/image.png",
        "embed-footer",
      ].join("\n\n"),
    );
  });
});
