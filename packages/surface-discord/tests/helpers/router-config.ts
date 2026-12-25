import { isRecord, parseCoreConfigResult } from "@stanley2058/lilac-utils";

export type RouterConfigOverride = Record<string, unknown>;

/** Core compiles the system prompt from files at runtime, so parsing alone leaves it out. */
export function parseTestRouterConfig(config: RouterConfigOverride) {
  const agent = isRecord(config.agent) ? config.agent : {};
  const systemPrompt = typeof agent.systemPrompt === "string" ? agent.systemPrompt : "";
  return parseCoreConfigResult(config).map((parsed) => ({
    ...parsed,
    agent: { ...parsed.agent, systemPrompt },
  }));
}
