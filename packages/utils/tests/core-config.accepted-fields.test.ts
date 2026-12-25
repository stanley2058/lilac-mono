import { expect, it } from "bun:test";

import { coreConfigInputSchemaV1 } from "../core-config/v1";
import { coreConfigInputSchemaV2 } from "../core-config/v2";

const V1_CONFIG = {
  surface: {
    router: {
      defaultMode: "active",
      sessionModes: {
        "123": { gate: true },
        chan: {
          model: "sonnet",
          additionalPrompts: [
            "Keep this session focused on release readiness.",
            "file:///tmp/session-memo.md",
          ],
        },
        public: { safetyMode: "restricted" },
        __heartbeat__: { model: "sonnet" },
        heartbeat: { model: "haiku" },
      },
    },
    heartbeat: { enabled: true, cron: "*/15 * * * *" },
    discord: {
      botName: "lilac",
      outputMode: "preview",
      previewFinalOutputStyle: "plain",
      outputNotification: true,
      workingIndicators: ["Planning", "Reading", "Tooling"],
      memberPresence: true,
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
  agent: {
    reasoningDisplay: "detailed",
    statsForNerds: { verbose: true },
    subagents: {
      profiles: {
        explore: {
          model: "sonnet",
          options: { anthropic: { thinking: { type: "enabled" } } },
        },
        general: { model: "openrouter/openai/gpt-4o-mini" },
        self: { model: "codex/gpt-5-mini" },
      },
    },
  },
  tools: {
    experimental_hashline_edit: true,
    web: {
      extract: { providers: ["tavily", "exa", "firecrawl"] },
      fetch: { mode: "provider-only" },
    },
  },
  plugins: {
    disabled: ["surface", "workflow"],
    config: { demo: { enabled: true, threshold: 2 } },
  },
  models: {
    capability: {
      overrides: {
        "openai-compatible/new-model": {
          inherit: "anthropic/claude-opus-4-6",
          limit: { context: 262144 },
          cost: {
            context_over_200k: { input: 10, output: 37.5, cache_read: 1, cache_write: 12.5 },
          },
        },
        "custom/private-model": {
          limit: { context: 131072, output: 8192 },
          cost: { input: 0.6, output: 2.4 },
          modalities: { input: ["text"], output: ["text"] },
        },
      },
    },
  },
};

const V2_CONFIG = {
  configVersion: 2,
  conversation: {
    thread: {
      summarization: {
        enabled: true,
        model: "openrouter/openai/gpt-4o-mini",
        concurrency: 4,
        batchSize: 24,
        includePromptContext: true,
      },
      autoInject: {
        enabled: true,
        plannerModel: "openrouter/openai/gpt-4o-mini",
        textPlannerModel: "openai/gpt-5.3-codex-spark",
        minTextUnits: 120,
        followUpMinTextUnits: 150,
        limit: 4,
        minScore: 0.2,
        expansionMinConfidence: 0.68,
        mode: "semantic" as const,
        filterCurrentParticipants: true,
      },
    },
  },
  models: {
    capability: {
      overrides: {
        "custom/private-model": {
          limit: { context: 131072, output: 8192 },
          cost: { input: 0.6, output: 2.4 },
          attachment: true,
          modalities: { input: ["text", "image", "pdf"], output: ["text"] },
        },
      },
    },
  },
};

it("keeps every configured v1 field", () => {
  const parsed = coreConfigInputSchemaV1.parse(V1_CONFIG);
  expect(parsed).toMatchObject(V1_CONFIG);
  expect(parsed.surface.router.sessionModes["123"]?.mode).toBeUndefined();
});

it("keeps every configured v2 field", () => {
  const parsed = coreConfigInputSchemaV2.parse(V2_CONFIG);
  expect(parsed).toMatchObject(V2_CONFIG);
  expect(parsed.conversation.thread.autoInject).toEqual(V2_CONFIG.conversation.thread.autoInject);
});

it.each([{ reasoningDisplay: "none" }, { statsForNerds: true }])(
  "accepts the alternative v1 agent value %p",
  (agent) => {
    expect(coreConfigInputSchemaV1.parse({ agent })).toMatchObject({ agent });
  },
);
