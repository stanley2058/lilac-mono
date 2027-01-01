import { describe, expect, it } from "bun:test";

import { coreConfigInputSchemaV1 } from "../core-config/v1";
import { coreConfigInputSchemaV2 } from "../core-config/v2";
import { coreConfigInputSchemaV3 } from "../core-config/v3";

import type { ModelCapabilityOverride } from "../core-config/types";

describe("coreConfigInputSchemaV1 models.capability", () => {
  it("defaults conversation thread summarization, embedding, and auto injection config", () => {
    const v2 = coreConfigInputSchemaV2.parse({ configVersion: 2 });
    expect(v2.conversation.thread.summarization).toEqual({
      enabled: false,
      model: "fast",
      concurrency: 1,
      batchSize: 32,
      includePromptContext: false,
    });
    expect(v2.conversation.thread.embedding).toEqual({
      enabled: false,
      model: "openai/text-embedding-3-small",
    });
    expect(v2.conversation.thread.autoInject).toEqual({
      enabled: false,
      minTextUnits: 10,
      followUpMinTextUnits: 10,
      limit: 3,
      minScore: 0.1,
      expansionMinConfidence: 0.65,
      mode: "hybrid",
      filterCurrentParticipants: false,
    });
  });

  it("rejects auto-inject expansion confidence outside zero through one", () => {
    expect(() =>
      coreConfigInputSchemaV2.parse({
        configVersion: 2,
        conversation: {
          thread: {
            autoInject: { expansionMinConfidence: 1.01 },
          },
        },
      }),
    ).toThrow();
  });

  it("migrates legacy decision modes to shadow and gives explicit gates precedence", () => {
    for (const autoInjectMode of ["decision", "jev"]) {
      const migrated = coreConfigInputSchemaV2.parse({
        conversation: {
          thread: {
            autoInjectMode,
            decisionAutoInject: { model: "openai/gpt-6-luna", relevanceMinProbability: 0.99 },
          },
        },
      });
      expect(migrated.conversation.thread.autoInject.gate).toEqual({
        mode: "shadow",
        model: ["openai/gpt-6-luna"],
        skipMinProbability: 0.8,
      });
      const explicit = coreConfigInputSchemaV2.parse({
        conversation: {
          thread: {
            autoInjectMode,
            autoInject: { gate: { mode: "off" } },
          },
        },
      });
      expect(explicit.conversation.thread.autoInject.gate?.mode).toBe("off");
    }
    for (const [thread, model] of [
      [{}, "typesafe/jev-1.13.0"],
      [{ jevAutoInject: { model: "openai/gpt-6-luna" } }, "openai/gpt-6-luna"],
      [
        {
          jevAutoInject: { model: "openai/gpt-6-luna" },
          decisionAutoInject: { model: ["openai/gpt-6-sol"] },
        },
        "openai/gpt-6-sol",
      ],
    ] as const) {
      const legacy = coreConfigInputSchemaV2.parse({
        conversation: { thread: { autoInjectMode: "jev", ...thread } },
      });
      expect(legacy.conversation.thread.autoInject.gate?.model).toEqual([model]);
    }
    const configured = coreConfigInputSchemaV2.parse({
      conversation: {
        thread: {
          autoInject: { gate: { model: ["typesafe/jev-1.13.0", "openai/gpt-6-luna"] } },
        },
      },
    });
    expect(configured.conversation.thread.autoInject.gate?.mode).toBe("shadow");
    for (const gate of [
      { model: [] },
      { mode: "invalid" },
      { skipMinProbability: 0.4 },
      { skipMinProbability: 1.1 },
    ]) {
      expect(() =>
        coreConfigInputSchemaV2.parse({ conversation: { thread: { autoInject: { gate } } } }),
      ).toThrow();
    }
  });

  it("rejects unknown auto inject modes and invalid ignored Decision settings", () => {
    expect(() =>
      coreConfigInputSchemaV2.parse({
        configVersion: 2,
        conversation: { thread: { autoInjectMode: "planner" } },
      }),
    ).toThrow();
    for (const decisionAutoInject of [
      { model: [] },
      { model: [""] },
      { casualMaxProbability: 1.2 },
      { jev: { recallMinProbability: -0.1 } },
      { luna: { relevanceMinProbability: 1.1 } },
    ]) {
      expect(() =>
        coreConfigInputSchemaV2.parse({
          configVersion: 2,
          conversation: { thread: { decisionAutoInject } },
        }),
      ).toThrow();
    }
  });

  it("defaults forceUnknownProviders and empty overrides", () => {
    const parsed = coreConfigInputSchemaV1.parse({});
    expect(parsed.models.capability.forceUnknownProviders).toEqual(["openai-compatible"]);
    expect(parsed.models.capability.overrides).toEqual({});
  });

  it.each([2, 3])("accepts partial upstream capability overrides in v%i", (configVersion) => {
    const overrides: Record<string, ModelCapabilityOverride> = {
      "codex/gpt-6-astra": { limit: { context: 395000 } },
      "openai/gpt-6-astra": { cost: { input: 0.6, context_over_200k: { input: 1 } } },
      "openai/gpt-6.1-sol": { attachment: false, modalities: { output: ["text"] } },
    };
    const schema = configVersion === 2 ? coreConfigInputSchemaV2 : coreConfigInputSchemaV3;
    const parsed = schema.parse({ configVersion, models: { capability: { overrides } } });
    expect(parsed.models.capability.overrides).toEqual(overrides);
  });

  it("keeps a default context override from a v1 config", () => {
    const overrides = { "codex/gpt-6-astra": { limit: { context: 1_050_000, default: 500_000 } } };
    const parsed = coreConfigInputSchemaV1.parse({ models: { capability: { overrides } } });
    expect(parsed.models.capability.overrides).toEqual(overrides);
  });

  it("rejects direct override without limit.context", () => {
    expect(() =>
      coreConfigInputSchemaV1.parse({
        models: {
          capability: {
            overrides: {
              "custom/private-model": {
                cost: {
                  input: 0.6,
                  output: 2.4,
                },
              },
            },
          },
        },
      }),
    ).toThrow("limit.context is required when inherit is not set");
  });

  it("rejects direct partial cost patches without inherit", () => {
    expect(() =>
      coreConfigInputSchemaV1.parse({
        models: {
          capability: {
            overrides: {
              "custom/private-model": {
                limit: {
                  context: 131072,
                },
                cost: {
                  input: 0.6,
                },
              },
            },
          },
        },
      }),
    ).toThrow("cost.input and cost.output are required when inherit is not set");
  });
});
