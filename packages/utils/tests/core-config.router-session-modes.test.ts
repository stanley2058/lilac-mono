import { describe, expect, it } from "bun:test";

import { parseCoreConfigV1ToUniversal, resolveRouterSessionConfig } from "../core-config";
import { coreConfigInputSchemaV1 } from "../core-config/v1";

describe("coreConfigInputSchemaV1 surface.router.sessionModes", () => {
  it("inherits every option independently from guild through parent and channel", () => {
    const parsed = parseCoreConfigV1ToUniversal({
      surface: {
        router: {
          sessionModes: {
            guild: {
              mode: "active",
              gate: false,
              model: "guild-model",
              safetyMode: "restricted",
              additionalPrompts: ["guild memo"],
            },
            parent: {
              gate: true,
              model: "parent-model",
            },
            channel: {
              model: "channel-model",
              additionalPrompts: [],
            },
          },
        },
      },
    });

    expect(
      resolveRouterSessionConfig(parsed, {
        sessionId: "channel",
        parentChannelId: "parent",
        guildId: "guild",
      }),
    ).toEqual({
      mode: "active",
      gate: true,
      model: "channel-model",
      safetyMode: "restricted",
      additionalPrompts: [],
    });
  });

  it("inherits fields added after the resolver", () => {
    const parsed = parseCoreConfigV1ToUniversal({
      surface: {
        router: {
          sessionModes: {
            guild: { gate: false },
            channel: { mode: "active" },
          },
        },
      },
    });
    Object.assign(parsed.surface.router.sessionModes.guild!, {
      futureOption: "guild-value",
    });

    const resolved = resolveRouterSessionConfig(parsed, {
      sessionId: "channel",
      guildId: "guild",
    }) as Record<string, unknown>;

    expect(resolved.futureOption).toBe("guild-value");
  });
});

describe("coreConfigInputSchemaV1 entity aliases", () => {
  it("accepts optional alias comments and legacy session strings", () => {
    const parsed = coreConfigInputSchemaV1.parse({
      entity: {
        users: {
          alice: {
            discord: "u1",
            comment: "Primary operator",
          },
        },
        sessions: {
          discord: {
            ops: {
              discord: "c1",
              comment: "Deploy coordination",
            },
            general: "c2",
          },
        },
      },
    });

    expect(parsed.entity?.users.alice).toEqual({
      discord: "u1",
      comment: "Primary operator",
    });
    expect(parsed.entity?.sessions.discord.ops).toEqual({
      discord: "c1",
      comment: "Deploy coordination",
    });
    expect(parsed.entity?.sessions.discord.general).toBe("c2");
  });
});
