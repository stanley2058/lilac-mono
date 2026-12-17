import { resolveSubagentPermissionProfile } from "@stanley2058/lilac-utils";
import { Result } from "better-result";

import { isHeartbeatSessionId } from "../../heartbeat/common";
import { TargetUnavailable } from "../../tools/agent-targets";
import { createOrchestrateTool, formatOrchestrateToolArgs } from "../../tools/orchestrate";
import { adaptToolResultToHost } from "../../tools/tool-result-adapters";
import type { CoreLevel1ToolSpec, CoreToolPlugin } from "../types";
import { markBoundedBuiltinOutput } from "../types";
import { worksForConversationSurface } from "./conversation-surface";
import { decodeCoreToolRequestMetadata } from "./local-tools";

type RunContext = Parameters<CoreLevel1ToolSpec["isEnabled"]>[0];

/**
 * Whether a run may act on subagents, runs, and threads: a primary or delegating subagent run
 * that works for a surface with thread control.
 */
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

const ORCHESTRATE_TOOL: CoreLevel1ToolSpec = markBoundedBuiltinOutput({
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
      ...(runtime.requestDeliveryKnown
        ? { requestDeliveryKnown: runtime.requestDeliveryKnown }
        : {}),
      ...(runtime.bus ? { bus: runtime.bus } : {}),
      ...(runtime.workflowProgressCards ? { progressCards: runtime.workflowProgressCards } : {}),
      ...(runtime.nativeSearch ? { native: runtime.nativeSearch } : {}),
      ...(subagentConfig.enabled && onSubagentDelegate ? { delegate: onSubagentDelegate } : {}),
    });
  },
});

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
