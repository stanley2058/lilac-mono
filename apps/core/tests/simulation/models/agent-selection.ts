import type { CoreConfig } from "@stanley2058/lilac-utils";
import type { WorkflowEngine } from "@stanley2058/lilac-workflow/workflow-engine";
import type { CoreProduction } from "../production";

type EngineInput = ConstructorParameters<typeof WorkflowEngine>[0];

/** How the engine chooses the models of its agents, as `create-core-runtime.ts` does it. */
export function agentSelection(
  core: CoreProduction,
  getConfig: () => Promise<CoreConfig>,
): Required<Pick<EngineInput, "validateAgentSelection" | "resolveAgentFallbacks">> {
  return {
    async validateAgentSelection({ profile, model: override, reasoning, options }) {
      const cfg = await getConfig();
      const resolved = core.runner.resolveAgentRunModel({
        cfg,
        runProfile: profile,
        ...(override ? { requestModelOverride: override } : {}),
        ...(reasoning ? { reasoningOverride: reasoning } : {}),
        ...(options ? { providerOptionsOverride: options } : {}),
      });
      return {
        model: resolved.head.spec,
        reasoning: resolved.head.reasoning ?? null,
        request: core.config.toDurableResolvedModelPlan(resolved, cfg.agent.reasoningDisplay),
      };
    },
    async resolveAgentFallbacks({ profile, model: override, reasoning }) {
      const cfg = await getConfig();
      return core.runner
        .resolveAgentRunModelFallbacks({
          cfg,
          runProfile: profile,
          ...(override ? { requestModelOverride: override } : {}),
          ...(reasoning ? { reasoningOverride: reasoning } : {}),
        })
        .map((fallback) =>
          core.config.toDurableResolvedModelRequest(fallback, cfg.agent.reasoningDisplay),
        );
    },
  };
}
