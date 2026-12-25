import { tool } from "ai";
import {
  agentProviderOptionSchema,
  modelCatalogCache,
  projectModelCatalog,
  configuredCatalogProviders,
} from "@stanley2058/lilac-utils";
import { modelRuleDefaults } from "@stanley2058/lilac-utils/model-rules";
import type { ServerTool } from "@stanley2058/lilac-plugin-runtime";
import { LEVEL1_TOOL_NAMES, type Level1ToolName } from "@stanley2058/lilac-coding-tools/schemas";
import { resolveSubagentPermissionProfile } from "@stanley2058/lilac-utils";
import path from "node:path";
import { z } from "zod";

import { getGithubEnvForBash } from "@stanley2058/lilac-surface-github/github-auth";
import { applyPatchTool } from "@stanley2058/lilac-execution/apply-patch";
import { bashToolWithCwd } from "@stanley2058/lilac-execution/bash";
import { fsTool, type ReadRemoteMedia } from "@stanley2058/lilac-execution/fs/fs";
import {
  readPublicRemoteMedia,
  readRemoteMedia,
} from "@stanley2058/lilac-execution/fs/remote-media-download";
import { subagentTools } from "../../tools/subagent";
import type {
  SubagentDelegationHandle,
  SubagentDelegationRegistration,
} from "@stanley2058/lilac-workflow/subagent-delegation";
import {
  summarizeApplyPatchFailure,
  summarizeBashFailure,
  summarizeReadOrEditFailure,
  summarizeSearchFailure,
  summarizeSubagentFailure,
} from "@stanley2058/lilac-execution/tool-failure-logging";
import {
  formatApplyPatchToolArgs,
  formatBashToolArgs,
  formatEditFileToolArgs,
  formatFuzzySearchToolArgs,
  formatGlobToolArgs,
  formatGrepToolArgs,
  formatReadFileToolArgs,
  formatSubagentDelegateToolArgs,
} from "@stanley2058/lilac-execution/tool-args-display";
import { defineLevel1Tool } from "./define-level1-tool";
import { resolveBackgroundJobModes } from "./job";
import { LOCAL_TOOLS_PLUGIN_ID } from "./plugin-ids";
import { type CoreLevel1ToolSpec, type CoreToolPlugin } from "../types";
import { isWebFetchAllowedForNativeProfile } from "@stanley2058/lilac-plugin-runtime/profile-authority";

type CoreToolBuildContext = Parameters<CoreLevel1ToolSpec["createTool"]>[0];

const localFsToolsByBuildContext = new WeakMap<CoreToolBuildContext, ReturnType<typeof fsTool>>();

type DelegateHandler = (
  registration: SubagentDelegationRegistration,
) => Promise<SubagentDelegationHandle>;
type AgentActivityHandler = (source: "tool" | "subagent") => void;

function isDelegateHandler(value: unknown): value is DelegateHandler {
  return typeof value === "function";
}

function isAgentActivityHandler(value: unknown): value is AgentActivityHandler {
  return typeof value === "function";
}

const coreToolRequestMetadataSchema = z
  .object({
    readFileDirectImageSupported: z.boolean().optional(),
    readFileDirectPdfSupported: z.boolean().optional(),
    readFileDirectAudioSupported: z.boolean().optional(),
    readFileDirectVideoSupported: z.boolean().optional(),
    controlCapability: z.string().optional(),
    heartbeat: z.boolean().optional(),
    onSubagentDelegate: z.custom<DelegateHandler>(isDelegateHandler).optional(),
    onActivity: z.custom<AgentActivityHandler>(isAgentActivityHandler).optional(),
  })
  .loose();

export function decodeCoreToolRequestMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
): z.output<typeof coreToolRequestMetadataSchema> {
  const decoded = coreToolRequestMetadataSchema.safeParse(metadata ?? {});
  return decoded.success ? decoded.data : {};
}

function getReadFileDirectMediaSupport(context: CoreToolBuildContext): {
  readonly image: boolean;
  readonly pdf: boolean;
  readonly audio: boolean;
  readonly video: boolean;
} {
  const metadata = decodeCoreToolRequestMetadata(context.requestContext?.metadata);
  return {
    image: metadata.readFileDirectImageSupported === true,
    pdf: metadata.readFileDirectPdfSupported === true,
    audio: metadata.readFileDirectAudioSupported === true,
    video: metadata.readFileDirectVideoSupported === true,
  };
}

function canReadRemoteMedia(context: CoreToolBuildContext): boolean {
  const config = context.runtime.config;
  if (!config || config.plugins.disabled.includes("web")) return false;
  if (context.runProfile === "primary") return true;
  return isWebFetchAllowedForNativeProfile({ config, profileName: context.runProfile });
}

function remoteMediaReader(context: CoreToolBuildContext): ReadRemoteMedia | undefined {
  if (!canReadRemoteMedia(context)) return undefined;
  return context.requestContext?.safetyMode === "restricted"
    ? (input) => readPublicRemoteMedia(input)
    : readRemoteMedia;
}

function getFsTools(context: CoreToolBuildContext): ReturnType<typeof fsTool> {
  const cached = localFsToolsByBuildContext.get(context);
  if (cached) return cached;

  const directMediaSupport = getReadFileDirectMediaSupport(context);
  const tools = fsTool(context.cwd, {
    includeEditFile: true,
    experimentalHashlineEdit:
      context.editingToolMode === "edit_file" &&
      context.runtime.config?.tools.editFile.hashline === true,
    fsBackend: context.runtime.config?.tools.fsBackend,
    readFileDirectImageSupported: directMediaSupport.image,
    readFileDirectPdfSupported: directMediaSupport.pdf,
    readFileDirectAudioSupported: directMediaSupport.audio,
    readFileDirectVideoSupported: directMediaSupport.video,
    readRemoteMedia: remoteMediaReader(context),
    maxOutputBytes: context.runtime.config?.tools.output.maxPreviewBytes,
    maxInlineMediaBytesPerPart: context.runtime.config?.tools.media.maxInlineBytesPerPart,
    maxInlineMediaBytesTotal: context.runtime.config?.tools.media.maxInlineBytesTotal,
    artifactOnly: context.requestContext?.safetyMode === "restricted",
    toolResultArtifacts: context.runtime.toolResultArtifacts,
    resourceAccess: context.runtime.resourceAccessForContext
      ? context.runtime.resourceAccessForContext(
          context.requestContext
            ? {
                requestId: context.requestContext.requestId,
                requestDeliveryId: context.requestContext.requestDeliveryId,
                sessionId: context.requestContext.sessionId,
                requestClient: context.requestContext.requestClient,
                serverOwnedRequest: context.requestContext.serverOwnedRequest,
                requestInitiator: context.requestContext.requestInitiator,
                requestInitiatorSessionId: context.requestContext.requestInitiatorSessionId,
                ...(context.runProfile === "primary"
                  ? {}
                  : { subagentProfile: context.runProfile }),
                safetyMode: context.requestContext.safetyMode,
                cwd: context.cwd,
              }
            : undefined,
        )
      : context.runtime.resourceAccess,
    requestContext: context.requestContext
      ? {
          requestId: context.requestContext.requestId,
          sessionId: context.requestContext.sessionId,
        }
      : undefined,
    loadInstructions: true,
  });
  localFsToolsByBuildContext.set(context, tools);
  return tools;
}

function getFsReadOnlyTool(
  name: "read" | "glob" | "grep" | "fuzzy_search",
  context: CoreToolBuildContext,
): unknown {
  const tools = getFsTools(context);
  return tools[name];
}

function getEditFileTool(context: CoreToolBuildContext): unknown {
  return (getFsTools(context) as ReturnType<typeof fsTool> & { readonly edit?: unknown }).edit;
}

function signalBuiltinToolHostError(message: string): never {
  throw new Error(message);
}

function getApplyPatchTool(context: CoreToolBuildContext) {
  const { dataDir } = context.runtime;
  return applyPatchTool({
    cwd: context.cwd,
    denyPaths: dataDir ? [path.join(dataDir, "secret")] : undefined,
  }).apply_patch;
}

function getDelegateHandler(requestContext: {
  metadata?: Readonly<Record<string, unknown>>;
}): DelegateHandler | undefined {
  return decodeCoreToolRequestMetadata(requestContext.metadata).onSubagentDelegate;
}

function getAgentActivityHandler(requestContext: {
  metadata?: Readonly<Record<string, unknown>>;
}): AgentActivityHandler | undefined {
  return decodeCoreToolRequestMetadata(requestContext.metadata).onActivity;
}

export const BUILTIN_LEVEL1_TOOLS = {
  bash: defineLevel1Tool("bounded", {
    name: "bash",
    isEnabled: () => true,
    formatArgs: formatBashToolArgs,
    summarizeFailure: ({ result }) => summarizeBashFailure(result),
    createTool: (context) => {
      const { cwd, runtime, requestContext, runProfile } = context;
      const onActivity = requestContext ? getAgentActivityHandler(requestContext) : undefined;
      const controlCapability = decodeCoreToolRequestMetadata(
        requestContext?.metadata,
      ).controlCapability;
      // The plugin generation can lag the config, so offer background only beside a loaded `job`.
      const backgroundModes = context.getLevel1ToolSpecs().has("job")
        ? resolveBackgroundJobModes(context)
        : null;
      const nativeProfile =
        runProfile === "primary" || !runtime.config
          ? undefined
          : resolveSubagentPermissionProfile(runtime.config, runProfile);
      return bashToolWithCwd(cwd, {
        environmentProvider: getGithubEnvForBash,
        ...(backgroundModes && runtime.jobs
          ? { background: { service: runtime.jobs, modes: backgroundModes, runProfile } }
          : {}),
        artifacts: runtime.toolResultArtifacts,
        outputConfig: runtime.config?.tools.output,
        onActivity: onActivity ? () => onActivity("tool") : undefined,
        controlCapability: typeof controlCapability === "string" ? controlCapability : undefined,
        nativeProfile,
        restricted: requestContext?.safetyMode === "restricted",
      }).bash;
    },
  }),
  read: defineLevel1Tool("bounded-and-aggregate-exempt", {
    name: "read",
    isEnabled: () => true,
    formatArgs: formatReadFileToolArgs,
    summarizeFailure: ({ result }) => summarizeReadOrEditFailure(result, "read"),
    createTool: (context) => getFsReadOnlyTool("read", context),
  }),
  read_video: defineLevel1Tool("bounded-and-aggregate-exempt", {
    name: "read_video",
    isEnabled: () => true,
    formatArgs: formatReadFileToolArgs,
    summarizeFailure: ({ result }) => summarizeSearchFailure(result, "read_video"),
    createTool: (context) => getFsTools(context).read_video,
  }),
  glob: defineLevel1Tool("generic", {
    name: "glob",
    isEnabled: (context) => context.requestContext?.safetyMode !== "restricted",
    formatArgs: formatGlobToolArgs,
    summarizeFailure: ({ result }) => summarizeSearchFailure(result, "glob"),
    createTool: (context) => getFsReadOnlyTool("glob", context),
  }),
  grep: defineLevel1Tool("bounded-and-aggregate-exempt", {
    name: "grep",
    isEnabled: (context) => context.requestContext?.safetyMode !== "restricted",
    formatArgs: formatGrepToolArgs,
    summarizeFailure: ({ result }) => summarizeSearchFailure(result, "grep"),
    createTool: (context) => getFsReadOnlyTool("grep", context),
  }),
  fuzzy_search: defineLevel1Tool("generic", {
    name: "fuzzy_search",
    isEnabled: (context) =>
      context.runtime.config?.tools.fsBackend === "fff" &&
      context.requestContext?.safetyMode !== "restricted",
    formatArgs: formatFuzzySearchToolArgs,
    summarizeFailure: ({ result }) => summarizeSearchFailure(result, "fuzzy_search"),
    createTool: (context) => getFsReadOnlyTool("fuzzy_search", context),
  }),
  edit: defineLevel1Tool("bounded", {
    name: "edit",
    isEnabled: (context) =>
      context.editingToolMode === "edit_file" &&
      context.requestContext?.safetyMode !== "restricted",
    formatArgs: formatEditFileToolArgs,
    summarizeFailure: ({ result }) => summarizeReadOrEditFailure(result, "edit"),
    createTool: (context) => getEditFileTool(context),
  }),
  patch: defineLevel1Tool("bounded", {
    name: "patch",
    isEnabled: (context) =>
      context.editingToolMode === "apply_patch" &&
      context.requestContext?.safetyMode !== "restricted",
    formatArgs: formatApplyPatchToolArgs,
    summarizeFailure: ({ result }) => summarizeApplyPatchFailure(result),
    createTool: (context) => getApplyPatchTool(context),
  }),
  model_catalog: defineLevel1Tool("bounded", {
    name: "model_catalog",
    isEnabled: ({ runtime }) => runtime.config?.configVersion === 3,
    formatArgs: () => "model catalog",
    summarizeFailure: ({ result }) => summarizeSearchFailure(result, "model_catalog"),
    createTool: ({ runtime }) =>
      tool({
        description:
          "List or inspect models for subagent_delegate and orchestrate (page size 20; use offset when omittedModels > 0). Exact model lookup returns reasoning levels, defaults, and agentOptions schema (check provider docs if unclear). Any listed model is delegable.",
        inputSchema: z.object({
          provider: z.string().optional().describe("Filter by provider ID."),
          search: z.string().optional().describe("Substring match on ID/label."),
          model: z
            .string()
            .optional()
            .describe("Exact alias or provider/model; includes defaults and agentOptions."),
          offset: z.number().int().min(0).default(0).describe("Pagination offset (page size 20)."),
        }),
        execute: async (input) => {
          const config = runtime.config;
          if (!config) return { providers: [], models: [], omittedModels: 0 };
          const registry = await modelCatalogCache.read();
          const search = input.search?.toLowerCase();
          const models = projectModelCatalog(config, registry)
            .filter(
              (entry) =>
                (!input.provider || entry.provider === input.provider) &&
                (!input.model || entry.id === input.model) &&
                (!search || `${entry.id} ${entry.label}`.toLowerCase().includes(search)),
            )
            .sort((a, b) => Number(a.legacy) - Number(b.legacy) || a.id.localeCompare(b.id));
          return {
            providers: configuredCatalogProviders(config),
            models: models.slice(input.offset, input.offset + 20).map((entry) => ({
              ...entry,
              ...(input.model
                ? {
                    defaults: modelRuleDefaults(config, `${entry.provider}/${entry.model}`),
                    aliasOptions: config.models.def[entry.id]?.options,
                    agentOptions: agentProviderOptionSchema(entry.provider)?.schema ?? null,
                  }
                : {}),
            })),
            omittedModels: Math.max(0, models.length - input.offset - 20),
          };
        },
      }),
  }),
  subagent_delegate: defineLevel1Tool("bounded", {
    name: "subagent_delegate",
    isEnabled: ({ runtime, subagentConfig, subagentDepth, requestContext }) =>
      Boolean(runtime.bus) &&
      subagentConfig.enabled &&
      subagentDepth < subagentConfig.maxDepth &&
      requestContext?.safetyMode !== "restricted",
    formatArgs: formatSubagentDelegateToolArgs,
    summarizeFailure: ({ result }) => summarizeSubagentFailure(result),
    createTool: ({ runtime, subagentConfig, requestContext, runProfile, getLevel1ToolSpecs }) => {
      if (!runtime.bus) {
        return signalBuiltinToolHostError("subagent_delegate requires bus");
      }
      if (!runtime.config) {
        return signalBuiltinToolHostError("subagent_delegate requires config");
      }
      return subagentTools({
        idleTimeoutMs: subagentConfig.idleTimeoutMs,
        maxDepth: subagentConfig.maxDepth,
        runProfile,
        config: runtime.config,
        modelPresets: runtime.config.models.def,
        delegatePromptOverlay: runtime.config.agent.subagents.delegatePromptOverlay,
        contextAvailable: getLevel1ToolSpecs().has("context"),
        orchestrateAvailable: getLevel1ToolSpecs().has("orchestrate"),
        onDelegate: requestContext ? getDelegateHandler(requestContext) : undefined,
      }).subagent_delegate;
    },
  }),
} satisfies {
  readonly [Name in Level1ToolName]: CoreLevel1ToolSpec & { readonly name: Name };
};

export function createLocalToolSpecs(): CoreLevel1ToolSpec[] {
  return LEVEL1_TOOL_NAMES.map((name) => BUILTIN_LEVEL1_TOOLS[name]);
}

export function createBuiltinLocalToolsPlugin(): CoreToolPlugin {
  return {
    meta: {
      id: LOCAL_TOOLS_PLUGIN_ID,
      name: "Built-in Local Tools",
    },
    create() {
      return {
        level1: createLocalToolSpecs(),
        level2: [] satisfies readonly ServerTool[],
      };
    },
  };
}
