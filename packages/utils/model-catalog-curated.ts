import type { CuratedCatalog } from "./model-catalog-curation";

/**
 * The models Lilac presents as current, plus values models.dev lacks or gets wrong. At a launch, run
 * `bun run build:model-catalog`, edit this file from its report, and set `reviewed` to that day.
 *
 * Values here win over models.dev. `inherit` only fills what both lack, so a new model can borrow
 * its predecessor's values until models.dev lists it. An entry also applies to the same model on
 * `codex`, `claude-code`, `openrouter` and `vercel`.
 */
export const curatedCatalog: CuratedCatalog = {
  reviewed: "2027-01-01",
  // Claude Code compacts for 400K by default.
  defaultContexts: { anthropic: 400_000 },
  models: {
    "openai/gpt-6.3-astra": { current: true },
    "openai/gpt-6.2-sol": { current: true },
    "openai/gpt-6.1-terra": { current: true },
    "openai/gpt-6-luna": { current: true },

    // Codex compacts early by default. The full window is still available.
    "codex/gpt-6.3-astra": { context: { default: 272_000 } },
    "codex/gpt-6.2-sol": { context: { default: 500_000 } },
    "codex/gpt-6.1-terra": { context: { default: 500_000 } },
    "codex/gpt-6-luna": { context: { default: 272_000 } },

    "anthropic/claude-fable-5-2": { current: true },
    "anthropic/claude-opus-5-6": { current: true },
    "anthropic/claude-sonnet-5-6": { current: true },
    "anthropic/claude-haiku-5-5": { current: true },

    "google/gemini-4-carbon": { current: true },
    "google/gemini-4-neon": { current: true },
    "google/gemini-helium": { current: true },
    "google/gemini-3.8-flash": { current: true },

    "xai/grok-4.7": { current: true },
  },
};
