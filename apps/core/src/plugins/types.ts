import type {
  NativeAttachmentOutput,
  NativeSecretRequestPort,
} from "@stanley2058/lilac-surface-native/tool-port";
import type {
  SurfaceAdapter,
  SurfaceOperationResult,
} from "@stanley2058/lilac-surface-contracts/adapter";
import type { RequestContext } from "@stanley2058/lilac-surface-contracts/server-tool";
import type { LilacBus } from "@stanley2058/lilac-event-bus";
import type { CoreConfig } from "@stanley2058/lilac-utils";
import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import type {
  Level1ToolSpec,
  LilacToolPlugin,
  ServerTool,
} from "@stanley2058/lilac-plugin-runtime";

import type {
  SurfaceAdapterResolver,
  SurfaceThreadControlResolver,
} from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import type { SubagentReader } from "@stanley2058/lilac-surface-native/subagents";
import type { NativeSearchService } from "@stanley2058/lilac-surface-native/search";
import type { DiscoveryService } from "@stanley2058/lilac-conversation-memory/discovery-service";
import type { ConversationThreadToolService } from "@stanley2058/lilac-conversation-memory/thread-service";
import type { TranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import type { ToolResultArtifactStore } from "@stanley2058/lilac-tool-results/core-artifact-store";
import type { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import type { WorkflowProgressCardService } from "@stanley2058/lilac-workflow/workflow-progress-projector";
import type { McpRegistryApi } from "@stanley2058/lilac-mcp/registry-types";
import type { McpOAuthProviderService } from "@stanley2058/lilac-mcp/oauth-provider";
import type { McpOAuthCallbackControl } from "@stanley2058/lilac-mcp/oauth-callback";
import type { RegisteredSurfacePlatform } from "@stanley2058/lilac-surface-contracts/types";
import type { AttachmentOutputLifecycle } from "../tools/attachment-output-lifecycle";
import type { ResourceAccess } from "@stanley2058/lilac-transcript/resource";
import type { JobService } from "@stanley2058/lilac-execution/jobs/job-service";
import type { ScheduleService } from "@stanley2058/lilac-workflow/schedules/schedule-service";
import type { QuestionService } from "@stanley2058/lilac-request-delivery/question-service";

export type CoreToolPluginRuntime = {
  dataDir?: string;
  bus?: LilacBus;
  blobStore?: BlobStore;
  attachmentOutputLifecycle?: AttachmentOutputLifecycle;
  nativeAttachmentOutput?: NativeAttachmentOutput;
  requestNativeSecret?: NativeSecretRequestPort;
  resourceAccess?: ResourceAccess;
  resourceAccessForContext?: (context: RequestContext | undefined) => ResourceAccess | undefined;
  surfaceAdapterResolver?: SurfaceAdapterResolver;
  threadControl?: SurfaceThreadControlResolver;
  /** Available once the agent runner has started. */
  subagentSnapshots?: () => SubagentReader | undefined;
  nativeAdapterForContext?: (context: RequestContext) => SurfaceOperationResult<SurfaceAdapter>;
  config?: CoreConfig;
  getConfig?: () => Promise<CoreConfig>;
  discovery?: DiscoveryService;
  nativeSearch?: NativeSearchService;
  conversationThreads?: ConversationThreadToolService;
  transcriptStore?: TranscriptStore;
  mcpRegistry?: McpRegistryApi;
  mcpOAuthProviders?: McpOAuthProviderService;
  mcpOAuthCallback?: McpOAuthCallbackControl;
  mcpConfigPath?: string;
  toolResultArtifacts?: ToolResultArtifactStore;
  durableWorkflowStore?: DurableWorkflowStore;
  workflowProgressCards?: WorkflowProgressCardService;
  questions?: QuestionService;
  jobs?: JobService;
  schedules?: ScheduleService;
};

const BOUNDED_BUILTIN_OUTPUT = Symbol("bounded-builtin-output");
const AGGREGATE_OUTPUT_BUDGET_EXEMPT = Symbol("aggregate-output-budget-exempt");
const DEFERRED_TOOL_SUMMARY = Symbol("deferred-tool-summary");

export type CoreLevel1ToolSpec = Level1ToolSpec<
  CoreToolPluginRuntime,
  RegisteredSurfacePlatform
> & {
  [BOUNDED_BUILTIN_OUTPUT]?: true;
  [AGGREGATE_OUTPUT_BUDGET_EXEMPT]?: true;
  [DEFERRED_TOOL_SUMMARY]?: string;
};

export function markBoundedBuiltinOutput<Spec extends CoreLevel1ToolSpec>(spec: Spec): Spec {
  return { ...spec, [BOUNDED_BUILTIN_OUTPUT]: true };
}

export function hasBoundedBuiltinOutput(spec: CoreLevel1ToolSpec): boolean {
  return spec[BOUNDED_BUILTIN_OUTPUT] === true;
}

export function markAggregateOutputBudgetExempt<Spec extends CoreLevel1ToolSpec>(spec: Spec): Spec {
  return { ...spec, [AGGREGATE_OUTPUT_BUDGET_EXEMPT]: true };
}

export function isAggregateOutputBudgetExempt(spec: CoreLevel1ToolSpec): boolean {
  return spec[AGGREGATE_OUTPUT_BUDGET_EXEMPT] === true;
}

/** `find_tools` lists the tool with this one-line summary until the agent loads its definition. */
export function markDeferred<Spec extends CoreLevel1ToolSpec>(summary: string, spec: Spec): Spec {
  return { ...spec, [DEFERRED_TOOL_SUMMARY]: summary };
}

export function deferredToolSummary(spec: CoreLevel1ToolSpec): string | undefined {
  return spec[DEFERRED_TOOL_SUMMARY];
}

export type CoreToolPlugin = LilacToolPlugin<
  CoreToolPluginRuntime,
  CoreLevel1ToolSpec,
  ServerTool<RegisteredSurfacePlatform>
>;
