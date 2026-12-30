import { Result } from "better-result";

import { TargetUnavailable } from "../../tools/agent-targets";
import { createContextTool, formatContextToolArgs } from "../../tools/context";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import type { CoreLevel1ToolSpec, CoreToolPlugin } from "../types";
import { markBoundedBuiltinOutput } from "../types";
import { worksForConversationSurface } from "./conversation-surface";
import { decodeCoreToolRequestMetadata } from "./local-tools";

/** The runner marks heartbeat runs and their subagents, which have no surface of their own. */
function isHeartbeat(requestContext: { readonly metadata?: Record<string, unknown> }): boolean {
  return decodeCoreToolRequestMetadata(requestContext.metadata).heartbeat === true;
}

const CONTEXT_TOOL: CoreLevel1ToolSpec = markBoundedBuiltinOutput({
  name: "context",
  supportsBatch: false,
  isEnabled: (context) => {
    if (!context.requestContext || !context.runtime.config) return false;
    return isHeartbeat(context.requestContext) || worksForConversationSurface(context);
  },
  formatArgs: formatContextToolArgs,
  createTool: (context) => {
    const { runtime, requestContext } = context;
    if (!runtime.config || !requestContext) {
      return adaptToolResultToHost(
        Result.err(new TargetUnavailable({ message: "context requires a request context" })),
      );
    }
    return createContextTool({
      config: runtime.config,
      cwd: context.cwd,
      runProfile: context.runProfile,
      canControl: context.getLevel1ToolSpecs().has("orchestrate"),
      heartbeat: isHeartbeat(requestContext),
      requestContext,
      ...(runtime.durableWorkflowStore ? { workflows: runtime.durableWorkflowStore } : {}),
      ...(runtime.transcriptStore ? { transcripts: runtime.transcriptStore } : {}),
      ...(runtime.subagentSnapshots ? { liveSubagents: runtime.subagentSnapshots } : {}),
      ...(runtime.threadControl ? { threadControl: runtime.threadControl } : {}),
      directory: {
        ...(runtime.nativeSearch ? { native: runtime.nativeSearch } : {}),
        ...(runtime.conversationThreads
          ? { conversationThreads: runtime.conversationThreads }
          : {}),
        ...(runtime.discovery ? { discovery: runtime.discovery } : {}),
        discordAdapter: () => runtime.surfaceAdapterResolver?.resolve("discord")?.adapter,
        ...(runtime.getConfig ? { getConfig: runtime.getConfig } : {}),
      },
    });
  },
});

export function createBuiltinContextPlugin(): CoreToolPlugin {
  return {
    meta: {
      id: "builtin-context",
      name: "Built-in Context",
    },
    create() {
      return {
        level1: [CONTEXT_TOOL],
        level2: [],
      };
    },
  };
}
