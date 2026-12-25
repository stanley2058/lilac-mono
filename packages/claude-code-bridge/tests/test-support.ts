import { createClaudeCode } from "@stanley2058/lilac-utils/claude-sdk";

import {
  materializeClaudeCodeRunResult,
  type ClaudeNativeQueryController,
} from "../claude-code-run";

type RunOptions = Parameters<typeof materializeClaudeCodeRunResult>[0];
export type ClaudeCodeSettings = Parameters<NonNullable<RunOptions["createModel"]>>[1];

export const CANDIDATE_ID = "22222222-2222-4222-8222-222222222222";

export function queryController(
  overrides: Partial<ClaudeNativeQueryController> = {},
): ClaudeNativeQueryController {
  return {
    getContextUsage: async () => ({ totalTokens: 700, maxTokens: 100_000 }),
    interrupt: async () => undefined,
    settle: async () => undefined,
    ...overrides,
  };
}

/** Starts a fresh native session unless `nativeSession` says otherwise. */
export async function materializeTestRun(overrides: Partial<RunOptions> = {}) {
  const settings: ClaudeCodeSettings[] = [];
  const provider = createClaudeCode();
  const run = (
    await materializeClaudeCodeRunResult({
      modelId: "sonnet",
      cwd: process.cwd(),
      tools: {},
      nativeSession: { mode: "fresh", sessionId: CANDIDATE_ID },
      execute: () => {
        throw new Error("not called");
      },
      createModel: (modelId, modelSettings) => {
        settings.push(modelSettings);
        return provider(modelId, modelSettings);
      },
      ...overrides,
    })
  ).unwrap();
  const agentSettings = settings[0];
  if (!agentSettings) throw new Error("agent settings were not captured");
  return { run, settings, agentSettings };
}
