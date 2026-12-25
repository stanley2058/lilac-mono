import { describe, expect, it } from "bun:test";

import { parseCoreConfigV2ToUniversal } from "../core-config";
import { coreConfigInputSchemaV1 } from "../core-config/v1";

describe("coreConfigInputSchemaV1 surface.discord.outputMode", () => {
  it("keeps outputNotification optional by default", () => {
    const parsed = coreConfigInputSchemaV1.parse({});
    expect(parsed.surface.discord.outputNotification).toBeUndefined();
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
