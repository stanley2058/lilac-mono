import type { McpRunScope } from "@stanley2058/lilac-mcp/registry-types";
import { bindMcpToolToSession } from "@stanley2058/lilac-mcp/session-context";
import type { ToolSet } from "ai";
import type { ClaudeCodeToolCatalogMetadataMap } from "@stanley2058/lilac-claude-code-bridge";
import {
  ToolPluginManager,
  decodeLevel1ExecutableMetadata,
  invokeLevel1CreateTool,
  invokeLevel1EditTargets,
  invokeLevel1IsEnabled,
  isPluginPanic,
  safePluginExceptionCause,
  type Level1ContributionInfo,
  type Level1ExecutionRequestContext,
  type Level1RunProfile,
  type Level1ToolSpecCapabilitySnapshot,
  type ServerTool,
  type ToolPluginCleanupError,
} from "@stanley2058/lilac-plugin-runtime";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import {
  createLogger,
  deriveSubagentIdleTimeoutMs,
  formatTaggedErrorForLog,
  getCoreConfig,
  profileIncludes,
  resolveCoreConfigPath,
  resolveSubagentPermissionProfile,
  type CoreConfig,
} from "@stanley2058/lilac-utils";

import { createBuiltinCoreToolPlugins } from "./builtin";
import { JOB_PLUGIN_ID, LOCAL_TOOLS_PLUGIN_ID } from "./builtin/plugin-ids";
import {
  buildUnifiedToolCatalogResult,
  catalogCandidateExecutable,
  createPortableToolSearch,
  formatCatalogNamespaceSummary,
  type CatalogNamespaceSummary,
  type CatalogToolCandidate,
  type CatalogToolEntry,
  type DeferredBuiltinSummary,
  type UnifiedToolCatalogInvalid,
} from "./tool-catalog";
import {
  assignCatalogToolNames,
  baseCatalogToolName,
  catalogToolStableId,
  type CatalogToolIdentity,
} from "@stanley2058/lilac-mcp/catalog-identity";
import {
  createMcpBinaryResultMaterializer,
  type McpBinaryResultMaterializerOptions,
  wrapMcpToolWithBinaryMaterialization,
} from "@stanley2058/lilac-mcp/binary-result-materializer";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import {
  deferredToolSummary,
  hasBoundedBuiltinOutput,
  isAggregateOutputBudgetExempt,
  type CoreLevel1ToolSpec,
  type CoreToolPluginRuntime,
} from "./types";
import type { RegisteredSurfacePlatform } from "@stanley2058/lilac-surface-contracts/types";

function isStructurallyAllowed(
  specName: string,
  contribution: Level1ContributionInfo,
  params: Pick<BuildLevel1ToolsetParams, "runProfile">,
  config: CoreConfig,
): boolean {
  if (params.runProfile === "primary") return true;
  const profile = resolveSubagentPermissionProfile(config, params.runProfile);
  // `job` lists, reads, and stops the background commands that `bash` starts, so it follows `bash`.
  // Only the built-in tool does; an external plugin's tool named `job` keeps its own allowlists.
  if (
    specName === "job" &&
    contribution.source === "builtin" &&
    contribution.pluginId === JOB_PLUGIN_ID
  ) {
    return (
      profileIncludes(profile.level1.plugins, LOCAL_TOOLS_PLUGIN_ID) &&
      profileIncludes(profile.level1.tools, "bash") &&
      profile.execution !== false
    );
  }
  if (!profileIncludes(profile.level1.plugins, contribution.pluginId)) return false;
  if (!profileIncludes(profile.level1.tools, specName)) return false;
  if (specName === "bash" && profile.execution === false) return false;
  if (["edit", "patch"].includes(specName) && !profile.workspaceWrites) return false;
  if (specName === "subagent_delegate" && !profile.delegation) return false;
  return true;
}

function isMcpStructurallyAllowed(params: {
  serverId: string;
  allowSubagents: boolean;
  rawName: string;
  modelName: string;
  runProfile: Level1RunProfile;
  config: CoreConfig;
}): boolean {
  if (params.runProfile === "primary") return true;
  if (!params.allowSubagents) return false;
  const profile = resolveSubagentPermissionProfile(params.config, params.runProfile);
  const serverAllowed =
    profileIncludes(profile.level1.plugins, "mcp") ||
    profileIncludes(profile.level1.plugins, `mcp:${params.serverId}`);
  if (!serverAllowed) return false;
  return (
    profileIncludes(profile.level1.tools, params.modelName) ||
    profileIncludes(profile.level1.tools, params.rawName)
  );
}

function builtinCatalogIdentity(name: string): CatalogToolIdentity {
  return { source: "builtin", sourceId: "lilac", rawToolName: name };
}

export type BuildLevel1ToolsetParams = {
  onMcpImageMaterialized?: McpBinaryResultMaterializerOptions["onImageMaterialized"];
  cwd: string;
  runProfile: Level1RunProfile;
  editingToolMode: "apply_patch" | "edit_file" | "none";
  subagentDepth: number;
  subagentConfig: {
    enabled: boolean;
    idleTimeoutMs?: number;
    maxDepth: number;
  };
  requestContext?: Level1ExecutionRequestContext<RegisteredSurfacePlatform>;
  onSelectCatalogIds?: (catalogIds: readonly string[]) => void;
  reportToolStatus?: (update: {
    toolCallId: string;
    status: "start" | "update" | "end";
    display: string;
    ok?: boolean;
    error?: string;
  }) => void | Promise<void>;
};

export type BuiltLevel1Toolset = {
  mcpDiagnostics?: string;
  release(): Promise<ResultType<void, ToolPluginCleanupError>>;
  /** Every executable tool, including deferred tools. */
  tools: ToolSet;
  specs: ReadonlyMap<string, CoreLevel1ToolSpec>;
  /** Builtins that may be active before any deferred catalog selection. */
  directToolNames: ReadonlySet<string>;
  catalog: readonly CatalogToolEntry[];
  catalogMetadata: ClaudeCodeToolCatalogMetadataMap;
  contributionInfo: ReadonlyMap<CoreLevel1ToolSpec, Level1ContributionInfo>;
  genericOutputNormalizerBypassTools: ReadonlySet<string>;
  aggregateOutputBudgetExemptTools: ReadonlySet<string>;
};

export class Level1ToolsetBuildFailed extends TaggedError("Level1ToolsetBuildFailed")<{
  readonly cause: import("@stanley2058/lilac-plugin-runtime").ToolPluginManagerError;
  readonly message: string;
}> {}

export class Level1ToolsetInvariantViolation extends TaggedError(
  "Level1ToolsetInvariantViolation",
)<{
  readonly message: string;
}> {}

export class Level1ToolsetAssemblyFailed extends TaggedError("Level1ToolsetAssemblyFailed")<{
  readonly cause: UnifiedToolCatalogInvalid;
  readonly message: string;
}> {}

type CreatedCoreToolPluginManager = ReturnType<typeof createCoreToolPluginManager>;
export type CoreToolPluginManager = Omit<
  CreatedCoreToolPluginManager,
  "getLevel2Capabilities" | "acquireGeneration"
> &
  Partial<Pick<CreatedCoreToolPluginManager, "getLevel2Capabilities" | "acquireGeneration">>;

export function resolveOpaquePluginConfig(config: CoreConfig, pluginId: string): unknown {
  return config.plugins?.config?.[pluginId];
}

export function assignOpaqueTool(target: ToolSet, name: string, executable: unknown): void {
  (target as Record<string, unknown>)[name] = executable;
}

export function createCoreToolPluginManager(params: {
  discordSearch?: Parameters<typeof createBuiltinCoreToolPlugins>[0];
  /** The owner that the native installation started with. A changed setting applies after a restart. */
  nativeOwnerId?: string;
  runtime: CoreToolPluginRuntime;
  dataDir: string;
}) {
  const logger = createLogger({
    module: "tool-plugin-manager",
  });

  const resolveConfig = async () =>
    params.runtime.config ?? params.runtime.getConfig?.() ?? (await getCoreConfig());

  const logPluginOperation = (
    operation: string,
    error: import("@stanley2058/lilac-plugin-runtime").ToolPluginManagerError,
  ): string => {
    const formatted = formatTaggedErrorForLog(error);
    logger.error("tool plugin operation failed", { operation, ...formatted });
    return `Tool plugin ${operation} failed: ${formatted.errorMessage}`;
  };

  const adaptPluginResultToHost = <T>(
    operation: string,
    result: ResultType<T, import("@stanley2058/lilac-plugin-runtime").ToolPluginManagerError>,
  ): T => {
    if (result.isErr()) {
      throw new Error(logPluginOperation(operation, result.error));
    }
    return result.value;
  };

  const pluginOperationFailure = (
    operation: string,
    error: import("@stanley2058/lilac-plugin-runtime").ToolPluginManagerError,
  ): Level1ToolsetBuildFailed =>
    new Level1ToolsetBuildFailed({
      cause: error,
      message: logPluginOperation(operation, error),
    });

  async function buildLevel1ToolsetResult(
    buildParams: BuildLevel1ToolsetParams,
  ): Promise<
    ResultType<
      BuiltLevel1Toolset,
      Level1ToolsetBuildFailed | Level1ToolsetInvariantViolation | Level1ToolsetAssemblyFailed
    >
  > {
    const initialized = await manager.init();
    if (initialized.isErr()) {
      return Result.err(pluginOperationFailure("init", initialized.error));
    }
    const generation = manager.acquireGeneration();
    const mcpRun = params.runtime.mcpRegistry?.acquireRun?.(
      buildParams.requestContext?.requestId ?? crypto.randomUUID(),
    );
    const release = async () => {
      const [, result] = await Promise.all([mcpRun?.release(), generation.release()]);
      return result;
    };
    const [built] = await Promise.allSettled([
      assembleLevel1ToolsetResult(buildParams, generation, mcpRun),
    ]);
    if (built.status === "fulfilled") {
      const toolset = built.value.unwrapOr(null);
      if (toolset) return Result.ok({ ...toolset, release });
    }
    const [cleanup] = await Promise.allSettled([release()]);
    if (built.status === "rejected" && isPluginPanic(built.reason)) {
      return adaptToolResultToHost(Result.err(built.reason));
    }
    if (cleanup.status === "rejected" && isPluginPanic(cleanup.reason)) {
      return adaptToolResultToHost(Result.err(cleanup.reason));
    }
    if (built.status === "rejected") {
      return adaptToolResultToHost(Result.err(safePluginExceptionCause(built.reason)));
    }
    if (cleanup.status === "rejected") {
      return adaptToolResultToHost(Result.err(safePluginExceptionCause(cleanup.reason)));
    }
    cleanup.value.match({
      ok: () => undefined,
      err: (error) =>
        logger.error("failed toolset generation cleanup", formatTaggedErrorForLog(error)),
    });
    return built.value.map((toolset) => ({ ...toolset, release }));
  }

  async function assembleLevel1ToolsetResult(
    buildParams: BuildLevel1ToolsetParams,
    generation: ReturnType<typeof manager.acquireGeneration>,
    mcpRun?: McpRunScope,
  ): Promise<
    ResultType<
      Omit<BuiltLevel1Toolset, "release">,
      Level1ToolsetBuildFailed | Level1ToolsetInvariantViolation | Level1ToolsetAssemblyFailed
    >
  > {
    const resolvedConfig = await resolveConfig();

    const tools: ToolSet = {} as ToolSet;
    const builtinTools: ToolSet = {} as ToolSet;
    const specs = new Map<string, CoreLevel1ToolSpec>();
    const builtinSpecsByName = new Map<string, CoreLevel1ToolSpec>();
    const contributionInfo = generation.level1ContributionInfo;
    const level1Capabilities = generation.level1Capabilities;
    const level1Specs = generation.level1;
    const capabilityForSpec = (
      spec: CoreLevel1ToolSpec,
    ): Level1ToolSpecCapabilitySnapshot<CoreToolPluginRuntime> => level1Capabilities.get(spec)!;
    const contributionForSpec = (spec: CoreLevel1ToolSpec): Level1ContributionInfo =>
      contributionInfo.get(spec)!;
    const nameForSpec = (spec: CoreLevel1ToolSpec): string => capabilityForSpec(spec).name;
    const runContext = {
      runtime: {
        ...params.runtime,
        dataDir: params.dataDir,
        config: resolvedConfig,
      },
      cwd: buildParams.cwd,
      runProfile: buildParams.runProfile,
      editingToolMode: buildParams.editingToolMode,
      subagentDepth: buildParams.subagentDepth,
      subagentConfig: {
        ...buildParams.subagentConfig,
        idleTimeoutMs:
          buildParams.subagentConfig.idleTimeoutMs ??
          deriveSubagentIdleTimeoutMs(resolvedConfig.agent.idleTimeoutMs),
      },
      requestContext: buildParams.requestContext,
    };

    const enabledSpecs: CoreLevel1ToolSpec[] = [];
    for (const spec of level1Specs) {
      const contribution = contributionForSpec(spec);
      const specName = nameForSpec(spec);
      const enabled = invokeLevel1IsEnabled({
        pluginId: contribution.pluginId,
        source: contribution.source,
        spec,
        capability: capabilityForSpec(spec),
        context: runContext,
      });
      if (enabled.isErr()) {
        return Result.err(pluginOperationFailure("level1.isEnabled", enabled.error));
      }
      const enabledValue = enabled.value;
      if (
        enabledValue &&
        isStructurallyAllowed(specName, contribution, buildParams, resolvedConfig)
      ) {
        enabledSpecs.push(spec);
      }
    }

    const builtinSpecs = enabledSpecs.filter(
      (spec) => contributionInfo.get(spec)?.source === "builtin",
    );
    const externalSpecs = enabledSpecs.filter(
      (spec) => contributionInfo.get(spec)?.source === "external",
    );
    const allMcpTools = params.runtime.mcpRegistry?.getTools() ?? [];
    const mcpBinaryMaterializer = buildParams.requestContext
      ? createMcpBinaryResultMaterializer({
          requestId: buildParams.requestContext.requestId,
          onImageMaterialized: buildParams.onMcpImageMaterialized,
        })
      : undefined;
    const deferredBuiltins: DeferredBuiltinSummary[] = [];
    const directToolNames = new Set<string>();
    for (const spec of builtinSpecs) {
      const name = nameForSpec(spec);
      const summary = deferredToolSummary(spec);
      if (summary === undefined) directToolNames.add(name);
      else deferredBuiltins.push({ name, summary });
    }
    const identities = [
      ...deferredBuiltins.map(({ name }) => builtinCatalogIdentity(name)),
      ...externalSpecs.map((spec) => {
        const contribution = contributionForSpec(spec);
        const specName = nameForSpec(spec);
        return {
          source: "plugin",
          sourceId: contribution.pluginId,
          rawToolName: specName,
        } as const;
      }),
      ...allMcpTools.map((entry) => entry.identity),
    ];
    const reservedNames = new Set(
      level1Specs.filter((spec) => contributionForSpec(spec).source === "builtin").map(nameForSpec),
    );
    reservedNames.add("find_tools");
    for (const { name } of deferredBuiltins) reservedNames.delete(name);
    const nameAssignment = assignCatalogToolNames(identities, reservedNames);
    if (nameAssignment.collisions.length > 0) {
      return Result.err(
        new Level1ToolsetInvariantViolation({
          message: `Unable to assign unique deferred catalog tool names: ${nameAssignment.collisions
            .map(
              (collision) =>
                `${collision.modelName}: ${collision.identities
                  .map((identity) => catalogToolStableId(identity))
                  .join(", ")}`,
            )
            .join("; ")}`,
        }),
      );
    }
    const mcpCatalogServerById = new Map(
      (params.runtime.mcpRegistry?.getCatalogServers() ?? []).map((server) => [
        server.serverId,
        server,
      ]),
    );
    const mcpTools: Array<(typeof allMcpTools)[number]> = [];
    for (const entry of allMcpTools) {
      const modelName = nameAssignment.byStableId.get(entry.stableId);
      if (!modelName) {
        return Result.err(
          new Level1ToolsetInvariantViolation({
            message: `MCP tool did not receive a model name: ${entry.stableId}`,
          }),
        );
      }
      if (
        isMcpStructurallyAllowed({
          serverId: entry.serverId,
          allowSubagents: mcpCatalogServerById.get(entry.serverId)?.allowSubagents === true,
          rawName: entry.rawName,
          modelName,
          runProfile: buildParams.runProfile,
          config: resolvedConfig,
        })
      ) {
        mcpTools.push(entry);
      }
    }
    const mcpToolCountsByServerId = new Map<string, number>();
    for (const entry of mcpTools) {
      mcpToolCountsByServerId.set(
        entry.serverId,
        (mcpToolCountsByServerId.get(entry.serverId) ?? 0) + 1,
      );
    }
    const mcpNamespaceSummaries: CatalogNamespaceSummary[] = [
      ...mcpToolCountsByServerId.entries(),
    ].map(([serverId, toolCount]) => {
      const description = mcpCatalogServerById.get(serverId)?.description;
      return {
        source: "mcp",
        sourceId: serverId,
        toolCount,
        ...(description === undefined ? {} : { description }),
      };
    });
    const mcpNamespaceSummaryByServerId = new Map(
      mcpNamespaceSummaries.map((summary) => [
        summary.sourceId,
        formatCatalogNamespaceSummary(summary),
      ]),
    );

    for (const spec of builtinSpecs) {
      const specName = nameForSpec(spec);
      specs.set(specName, spec);
      builtinSpecsByName.set(specName, spec);
    }
    for (const spec of externalSpecs) {
      const contribution = contributionForSpec(spec);
      const specName = nameForSpec(spec);
      const stableId = catalogToolStableId({
        source: "plugin",
        sourceId: contribution.pluginId,
        rawToolName: specName,
      });
      const modelName = nameAssignment.byStableId.get(stableId);
      if (!modelName) {
        return Result.err(
          new Level1ToolsetInvariantViolation({
            message: `External plugin tool did not receive a model name: ${stableId}`,
          }),
        );
      }
      specs.set(modelName, spec);
    }

    const buildContext = {
      ...runContext,
      getTools: () => builtinTools,
      getLevel1ToolSpecs: () => builtinSpecsByName,
      resolveEditTargets: async <TArgs>(
        spec: CoreLevel1ToolSpec,
        args: TArgs,
        context: { cwd: string },
      ) => {
        const contribution = contributionForSpec(spec);
        const resolved = await invokeLevel1EditTargets({
          pluginId: contribution.pluginId,
          source: contribution.source,
          spec,
          capability: capabilityForSpec(spec),
          args,
          cwd: context.cwd,
        });
        return adaptPluginResultToHost("level1.editTargets", resolved) ?? [];
      },
      reportToolStatus: buildParams.reportToolStatus,
    };

    const candidates: CatalogToolCandidate[] = [];
    for (const spec of builtinSpecs) {
      const contribution = contributionForSpec(spec);
      const specName = nameForSpec(spec);
      const executable = invokeLevel1CreateTool({
        pluginId: contribution.pluginId,
        source: contribution.source,
        spec,
        capability: capabilityForSpec(spec),
        context: buildContext,
      });
      if (executable.isErr()) {
        return Result.err(pluginOperationFailure("level1.createTool", executable.error));
      }
      const executableValue = adaptToolResultToHost(executable);
      assignOpaqueTool(builtinTools, specName, executableValue);
      if (deferredToolSummary(spec) === undefined) {
        assignOpaqueTool(tools, specName, executableValue);
        continue;
      }
      const metadata = decodeLevel1ExecutableMetadata(contribution.pluginId, executableValue);
      if (metadata.isErr()) {
        return Result.err(pluginOperationFailure("level1.executableMetadata", metadata.error));
      }
      candidates.push({
        identity: builtinCatalogIdentity(specName),
        ...(metadata.value.description === undefined
          ? {}
          : { description: metadata.value.description }),
        tool: executableValue,
      });
    }

    for (const spec of externalSpecs) {
      const contribution = contributionForSpec(spec);
      const specName = nameForSpec(spec);
      const identity = {
        source: "plugin",
        sourceId: contribution.pluginId,
        rawToolName: specName,
      } as const;
      const executable = invokeLevel1CreateTool({
        pluginId: contribution.pluginId,
        source: contribution.source,
        spec,
        capability: capabilityForSpec(spec),
        context: buildContext,
      });
      if (executable.isErr()) {
        return Result.err(pluginOperationFailure("level1.createTool", executable.error));
      }
      const executableValue = adaptToolResultToHost(executable);
      const metadata = decodeLevel1ExecutableMetadata(contribution.pluginId, executableValue);
      if (metadata.isErr()) {
        return Result.err(pluginOperationFailure("level1.executableMetadata", metadata.error));
      }
      const metadataValue = metadata.value;
      candidates.push({
        identity,
        ...(metadataValue.title === undefined ? {} : { title: metadataValue.title }),
        ...(metadataValue.description === undefined
          ? {}
          : { description: metadataValue.description }),
        tool: executableValue,
      });
    }
    for (const entry of mcpTools) {
      const namespaceSummary = mcpNamespaceSummaryByServerId.get(entry.serverId);
      const scopedTool = bindMcpToolToSession(
        mcpRun?.bindTool(entry) ?? entry.tool,
        buildParams.requestContext?.sessionId,
      );
      candidates.push({
        identity: entry.identity,
        ...(entry.title === undefined ? {} : { title: entry.title }),
        ...(entry.description === undefined ? {} : { description: entry.description }),
        ...(namespaceSummary === undefined ? {} : { namespaceSummary }),
        tool: mcpBinaryMaterializer
          ? wrapMcpToolWithBinaryMaterialization(scopedTool, mcpBinaryMaterializer)
          : scopedTool,
      });
    }

    const catalogReservedNames = new Set(reservedNames);
    for (const candidate of candidates) {
      const assignedName = nameAssignment.byStableId.get(catalogToolStableId(candidate.identity));
      const baseName = baseCatalogToolName(candidate.identity);
      if (assignedName !== baseName) catalogReservedNames.add(baseName);
    }
    const catalogResult = buildUnifiedToolCatalogResult({
      candidates,
      reservedNames: catalogReservedNames,
    });
    if (catalogResult.isErr()) {
      return Result.err(
        new Level1ToolsetAssemblyFailed({
          cause: catalogResult.error,
          message: catalogResult.error.message,
        }),
      );
    }
    const catalog = catalogResult.value;
    for (const entry of catalog.entries) {
      assignOpaqueTool(tools, entry.modelName, catalogCandidateExecutable(entry));
    }
    if (catalog.entries.length > 0) {
      directToolNames.add("find_tools");
      const searchTool = createPortableToolSearch({
        catalog: catalog.entries,
        builtinSummaries: deferredBuiltins,
        namespaceSummaries: mcpNamespaceSummaries,
        onSelectCatalogIds: buildParams.onSelectCatalogIds,
      });
      assignOpaqueTool(tools, "find_tools", searchTool);
    }

    const mcpDiagnostics = params.runtime.mcpRegistry
      ?.list()
      .filter((status) => status.status !== "available")
      .filter(
        (status) =>
          buildParams.runProfile === "primary" ||
          mcpTools.some((entry) => entry.serverId === status.serverId),
      )
      .map((status) => `${status.serverId}: ${status.error}`)
      .join("\n");
    return Result.ok({
      ...(mcpDiagnostics ? { mcpDiagnostics: `MCP server availability:\n${mcpDiagnostics}` } : {}),
      tools,
      specs,
      directToolNames,
      catalog: catalog.entries,
      catalogMetadata: catalog.catalogMetadata,
      contributionInfo,
      genericOutputNormalizerBypassTools: new Set(
        [...specs.entries()]
          .filter(
            ([, spec]) =>
              contributionForSpec(spec).source === "builtin" && hasBoundedBuiltinOutput(spec),
          )
          .map(([modelName]) => modelName),
      ),
      aggregateOutputBudgetExemptTools: new Set(
        [...specs.entries()]
          .filter(
            ([, spec]) =>
              contributionForSpec(spec).source === "builtin" && isAggregateOutputBudgetExempt(spec),
          )
          .map(([modelName]) => modelName),
      ),
    });
  }

  const manager = new ToolPluginManager<CoreToolPluginRuntime, CoreLevel1ToolSpec, ServerTool>({
    runtime: params.runtime,
    dataDir: params.dataDir,
    configPath: resolveCoreConfigPath({ dataDir: params.dataDir }),
    logger,
    builtinPlugins: createBuiltinCoreToolPlugins(params.discordSearch, params.nativeOwnerId),
    getDisabledPluginIds: async () => (await resolveConfig()).plugins?.disabled ?? [],
    getPluginConfig: async (pluginId: string) =>
      resolveOpaquePluginConfig(await resolveConfig(), pluginId),
    getLevel1RegistrationKey: (_spec, contribution, capturedName) =>
      contribution.source === "builtin"
        ? capturedName
        : JSON.stringify([contribution.pluginId, capturedName]),
    adaptLevel1Item: (spec) => spec,
    adaptLevel2Item: (tool) => tool,
  });

  return {
    init: () => manager.init(),
    destroy: () => manager.destroy(),
    reload: () => manager.reload(),
    ensureFresh: () => manager.ensureFresh(),
    getStatuses: () => manager.getStatuses(),
    getLevel2Tools: () => manager.getLevel2Items(),
    getLevel2ContributionInfo: () => manager.getLevel2ContributionInfo(),
    getLevel2Capabilities: () => manager.getLevel2Capabilities(),
    acquireGeneration: () => manager.acquireGeneration(),
    buildLevel1ToolsetResult,
  };
}
