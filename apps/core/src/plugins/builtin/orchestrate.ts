import { resolveSubagentPermissionProfile } from "@stanley2058/lilac-utils";
import { Result } from "better-result";

import { isHeartbeatSessionId } from "@stanley2058/lilac-surface-contracts/heartbeat-session";
import { TargetUnavailable } from "../../tools/agent-targets";
import { createOrchestrateTool, formatOrchestrateToolArgs } from "../../tools/orchestrate";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import type { CoreLevel1ToolSpec, CoreToolPlugin } from "../types";
import { markBoundedBuiltinOutput, markDeferred } from "../types";
import { worksForConversationSurface } from "./conversation-surface";
import { decodeCoreToolRequestMetadata } from "./local-tools";

type RunContext = Parameters<CoreLevel1ToolSpec["isEnabled"]>[0];

function canOrchestrate(context: RunContext): boolean {
  const { runtime, requestContext, runProfile, subagentDepth, subagentConfig } = context;
  if (!requestContext || !runtime.config) return false;
  if (requestContext.safetyMode === "restricted") return false;
  if (isHeartbeatSessionId(requestContext.sessionId)) return false;
  if (!worksForConversationSurface(context)) return false;
  if (runProfile === "primary") return true;
  if (!subagentConfig.enabled || subagentDepth >= subagentConfig.maxDepth) return false;
  return resolveSubagentPermissionProfile(runtime.config, runProfile).delegation;
}

const ORCHESTRATE_TOOL: CoreLevel1ToolSpec = markDeferred(
  "message, steer, or interrupt subagents and threads",
  markBoundedBuiltinOutput({
    name: "orchestrate",
    supportsBatch: false,
    isEnabled: canOrchestrate,
    formatArgs: formatOrchestrateToolArgs,
    createTool: (context) => {
      const { runtime, requestContext, subagentConfig } = context;
      if (!runtime.config || !requestContext) {
        return adaptToolResultToHost(
          Result.err(new TargetUnavailable({ message: "orchestrate requires a request context" })),
        );
      }
      const { onSubagentDelegate } = decodeCoreToolRequestMetadata(requestContext.metadata);
      return createOrchestrateTool({
        config: runtime.config,
        cwd: context.cwd,
        runProfile: context.runProfile,
        idleTimeoutMs: subagentConfig.idleTimeoutMs,
        maxDepth: subagentConfig.maxDepth,
        requestContext,
        ...(runtime.durableWorkflowStore ? { workflows: runtime.durableWorkflowStore } : {}),
        ...(runtime.subagentSnapshots ? { liveSubagents: runtime.subagentSnapshots } : {}),
        ...(runtime.threadControl ? { threadControl: runtime.threadControl } : {}),
        ...(runtime.bus ? { bus: runtime.bus } : {}),
        ...(runtime.workflowProgressCards ? { progressCards: runtime.workflowProgressCards } : {}),
        ...(runtime.nativeSearch ? { native: runtime.nativeSearch } : {}),
        ...(subagentConfig.enabled && onSubagentDelegate ? { delegate: onSubagentDelegate } : {}),
      });
    },
  }),
);

export function createBuiltinOrchestratePlugin(): CoreToolPlugin {
  return {
    meta: {
      id: "builtin-orchestrate",
      name: "Built-in Orchestration",
    },
    create() {
      return {
        level1: [ORCHESTRATE_TOOL],
        level2: [],
      };
    },
  };
}
