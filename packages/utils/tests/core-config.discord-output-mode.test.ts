import { describe, expect, it } from "bun:test";

import { parseCoreConfigV2ToUniversal } from "../core-config";
import { coreConfigInputSchemaV1 } from "../core-config/v1";

describe("coreConfigInputSchemaV1 surface.discord.outputMode", () => {
  it("accepts preview mode", () => {
    const parsed = coreConfigInputSchemaV1.parse({
      surface: {
        discord: {
          botName: "lilac",
          outputMode: "preview",
        },
      },
    });

    expect(parsed.surface.discord.outputMode).toBe("preview");
  });

  it("accepts plain previewFinalOutputStyle", () => {
    const parsed = coreConfigInputSchemaV1.parse({
      surface: {
        discord: {
          botName: "lilac",
          outputMode: "preview",
          previewFinalOutputStyle: "plain",
        },
      },
    });

    expect(parsed.surface.discord.previewFinalOutputStyle).toBe("plain");
  });

  it("keeps outputNotification optional by default", () => {
    const parsed = coreConfigInputSchemaV1.parse({});
    expect(parsed.surface.discord.outputNotification).toBeUndefined();
  });

  it("accepts outputNotification=true", () => {
    const parsed = coreConfigInputSchemaV1.parse({
      surface: {
        discord: {
          botName: "lilac",
          outputNotification: true,
        },
      },
    });

    expect(parsed.surface.discord.outputNotification).toBe(true);
  });

  it("accepts custom workingIndicators", () => {
    const parsed = coreConfigInputSchemaV1.parse({
      surface: {
        discord: {
          botName: "lilac",
          workingIndicators: ["Planning", "Reading", "Tooling"],
        },
      },
    });

    expect(parsed.surface.discord.workingIndicators).toEqual(["Planning", "Reading", "Tooling"]);
  });

  it("uses surface workingIndicators unless Discord overrides them", () => {
    const shared = parseCoreConfigV2ToUniversal({
      configVersion: 2,
      surface: { workingIndicators: ["Brewing"] },
    });
    expect(shared.surface.workingIndicators).toEqual(["Brewing"]);
    expect(shared.surface.discord.workingIndicators).toEqual(["Brewing"]);

    const overridden = parseCoreConfigV2ToUniversal({
      configVersion: 2,
      surface: { workingIndicators: ["Brewing"], discord: { workingIndicators: ["Planning"] } },
    });
    expect(overridden.surface.workingIndicators).toEqual(["Brewing"]);
    expect(overridden.surface.discord.workingIndicators).toEqual(["Planning"]);

    const defaults = parseCoreConfigV2ToUniversal({ configVersion: 2 });
    expect(defaults.surface.discord.workingIndicators).toEqual(defaults.surface.workingIndicators);
    expect(defaults.surface.workingIndicators).toContain("Alchemizing");
  });

  it("keeps memberPresence optional by default", () => {
    const parsed = coreConfigInputSchemaV1.parse({});
    expect(parsed.surface.discord.memberPresence).toBeUndefined();
  });

  it("accepts memberPresence=true", () => {
    const parsed = coreConfigInputSchemaV1.parse({
      surface: {
        discord: {
          botName: "lilac",
          memberPresence: true,
        },
      },
    });

    expect(parsed.surface.discord.memberPresence).toBe(true);
  });

  it("accepts markdown table render experimental overrides", () => {
    const parsed = coreConfigInputSchemaV1.parse({
      surface: {
        discord: {
          botName: "lilac",
          experimental: {
            markdownTableRender: {
              enabled: true,
              style: "ascii",
              maxWidth: 100,
              fallbackMode: "passthrough",
            },
          },
        },
      },
    });

    expect(parsed.surface.discord.experimental.markdownTableRender).toEqual({
      enabled: true,
      style: "ascii",
      maxWidth: 100,
      fallbackMode: "passthrough",
    });
  });
});

describe("surface.discord.outputPreviewDelay", () => {
  const delayMs = (outputPreviewDelay?: unknown) =>
    parseCoreConfigV2ToUniversal({
      configVersion: 2,
      surface: { discord: outputPreviewDelay === undefined ? {} : { outputPreviewDelay } },
    }).surface.discord.outputPreviewDelayMs;

  it("defaults to 60 seconds with commentary and 90 without", () => {
    const expected = { withCommentary: 60_000, withoutCommentary: 90_000 };
    expect(delayMs()).toEqual(expected);
    expect(parseCoreConfigV2ToUniversal({ configVersion: 2 }).surface.discord).toMatchObject({
      outputPreviewDelayMs: expected,
    });
  });

  it.each([
    [0, 0, 0],
    [45, 45_000, 45_000],
    [[10, 20.5], 10_000, 20_500],
  ])("accepts %p", (input, withCommentary, withoutCommentary) => {
    expect(delayMs(input)).toEqual({ withCommentary, withoutCommentary });
  });

  it.each([[-1], ["60"], [[60]], [[60, 90, 120]], [[90, 60]], [86_401]])("rejects %p", (input) => {
    expect(() => delayMs(input)).toThrow();
  });
});
