import path from "node:path";
import type { ToolSet } from "ai";
import type { CoreToolPluginManager } from "../../../../src/plugins";
import type { RequestPipeline } from "../../../../src/runtime/request-pipeline";
import type { Generation } from "../../engine/simulation";
import { followHostWork } from "../../engine/host-files";
import type { CoreExtension, ExtendCore } from "../core-extension";
import type { SimulatedQuestions } from "../questions";
import type { KitName } from "./kit-names";
import { openKitServices, type KitProduction } from "./kit-services";
import type { Editing } from "./plan";
import type { ToolProduction } from "./production";
import { attachmentLifecycle, startToolServer, type ToolServer } from "./server";
import type { EquippedRun } from "./steps";
import { createSubagentParts, type SubagentSetup } from "./subagents";

export const JOB_DB = "background-jobs.db";

/** `read_video` runs `ffmpeg` in a way that is not simulated, so that this takes no time. */
function followed(tools: ToolSet): ToolSet {
  const video = tools.read_video;
  if (!video?.execute) return tools;
  const { execute } = video;
  return {
    ...tools,
    read_video: {
      ...video,
      async execute(input, options) {
        let result: unknown;
        await followHostWork(async () => {
          result = await execute(input, options);
        });
        return result;
      },
    },
  };
}

function watchBash(tools: ToolSet, pending: Set<string>): ToolSet {
  const bash = tools.bash;
  if (!bash?.execute) return tools;
  const { execute } = bash;
  return {
    ...tools,
    bash: {
      ...bash,
      async execute(input, options) {
        pending.add(options.toolCallId);
        try {
          return await execute(input, options);
        } finally {
          pending.delete(options.toolCallId);
        }
      },
    },
  };
}

/** Adds the simulated tools to those of Core, and chooses how the model changes files. */
function withSimulated(
  manager: CoreToolPluginManager,
  simulated: ToolSet,
  editing: Editing,
  onRun: (run: Omit<EquippedRun, "generation" | "at">) => void,
  watch: (tools: ToolSet, deliveryId: string | undefined) => ToolSet,
): CoreToolPluginManager {
  const names = Object.keys(simulated);
  return {
    ...manager,
    async buildLevel1ToolsetResult(params) {
      const {
        requestId,
        requestDeliveryId,
        sessionId = "",
        safetyMode,
      } = params.requestContext ?? {};
      const built = await manager.buildLevel1ToolsetResult({
        ...params,
        ...(params.editingToolMode === "none"
          ? {}
          : { editingToolMode: editing === "patch" ? "apply_patch" : "edit_file" }),
      });
      if (built.isErr()) return built;
      const pendingBash = new Set<string>();
      if (requestId)
        onRun({
          pendingBash,
          requestId,
          deliveryId: requestDeliveryId,
          sessionId,
          isRestricted: safetyMode === "restricted",
          tools: Object.keys(built.value.tools),
        });
      return built.map((toolset) => ({
        ...toolset,
        tools: {
          ...watch(watchBash(followed(toolset.tools), pendingBash), requestDeliveryId),
          ...simulated,
        },
        directToolNames: new Set([...toolset.directToolNames, ...names]),
        genericOutputNormalizerBypassTools: new Set([
          ...toolset.genericOutputNormalizerBypassTools,
          ...names,
        ]),
      }));
    },
  };
}

/** What the surface of web clients gives to the tools, where Core has one. */
function nativePortsOf({ native }: RequestPipeline) {
  return {
    nativeSearch: native?.search,
    nativeAdapterForContext: native?.nativeAdapterForContext,
    resourceAccessForContext: native?.resourceAccessForContext,
    nativeAttachmentOutput: native?.attachmentOutput,
    requestNativeSecret: native?.requestSecret,
  };
}

/** The tools of one life of Core with the services that only they use, as `create-core-runtime.ts` builds them. */
export async function startCoreTools(
  core: Parameters<ExtendCore>[0],
  input: {
    readonly production: ToolProduction;
    /** Where the agent works. */
    readonly workspace: string;
    readonly editing: Editing;
    readonly runs: EquippedRun[];
    /** Makes the tool server of this instance known to the programs of its host. */
    readonly listen: (generation: Generation, handle: ToolServer["handle"]) => void;
    /** Its agents can delegate work to others. */
    readonly subagents?: SubagentSetup;
    /** What the agent works with besides files and commands. */
    readonly kit?: { readonly name: KitName; readonly production: KitProduction };
    /** Its agents can wake themselves later. */
    readonly hasSchedules?: boolean;
    /** Questions to users, if its agents ask any. */
    readonly questions?: SimulatedQuestions;
  },
): Promise<CoreExtension> {
  const { generation, pipeline, directory, blobStore, config, fatal } = core;
  const { production, workspace, editing } = input;
  const store = new production.jobStore.SqliteJobStore({ dbPath: path.join(directory, JOB_DB) });
  const closeJobs = core.closing(store);
  const jobs = new production.jobs.JobService({
    store,
    logDir: path.join(directory, "background-jobs"),
    reportPanic: fatal,
  });
  pipeline.jobs = jobs;
  jobs.reconcileAfterRestart();
  const toolResultArtifacts = production.artifacts.createToolResultArtifactStore(
    path.join(directory, "tool-results"),
    blobStore,
  );
  await production.temporaryFiles.removeToolTemporaryFiles();
  const opened = await toolResultArtifacts.init();
  if (opened.isErr()) throw opened.error;
  const cache = production.requestCache.createRequestMessageCache();
  pipeline.requestMessageCache = cache;
  const services = input.kit && openKitServices(input.kit.name, core, input.kit.production);
  let manager!: CoreToolPluginManager;
  let server!: ToolServer;
  return {
    workspace,
    parts: {
      toolServer: {
        port: 0,
        create(surfaces) {
          manager = production.plugins.createCoreToolPluginManager({
            dataDir: directory,
            nativeOwnerId: config.surface.native.auth.ownerId,
            runtime: {
              bus: core.bus,
              blobStore,
              config,
              toolResultArtifacts,
              resourceAccess: pipeline.resources ?? undefined,
              jobs,
              transcriptStore: core.transcripts,
              durableWorkflowStore: core.workflows,
              surfaceAdapterResolver: surfaces.adapterResolver(),
              threadControl: surfaces.threadControlResolver(),
              ...nativePortsOf(pipeline),
              ...(input.hasSchedules ? { schedules: pipeline.schedules! } : {}),
              ...(pipeline.questions ? { questions: pipeline.questions } : {}),
              workflowProgressCards: pipeline.workflowProgress ?? undefined,
              subagentSnapshots: () => pipeline.agentRunner ?? undefined,
              attachmentOutputLifecycle: attachmentLifecycle(production, core.coordinator),
              ...services?.runtime,
            },
          });
          server = startToolServer({
            production,
            cache,
            pluginManager: manager,
            config,
            workspace,
            logger: core.logger,
            fatal,
          });
          input.listen(generation, server.handle);
          return server.part;
        },
      },
      ...(input.subagents
        ? createSubagentParts(core, input.subagents, { toolResultArtifacts })
        : {}),
    },
    releases: {
      "temporaryFiles.remove": () => production.temporaryFiles.removeToolTemporaryFiles(),
      "jobStore.close": closeJobs,
      ...services?.releases,
    },
    equip: (simulated) => ({
      pluginManager: withSimulated(
        manager,
        simulated,
        editing,
        (run) => input.runs.push({ ...run, generation, at: generation.simulation.now }),
        (built, deliveryId) => input.questions?.watch(generation, built, deliveryId) ?? built,
      ),
      toolResultArtifacts,
      cwd: workspace,
      ...server.authority,
      workflowSubagentDispatcher: pipeline.subagentDispatcher ?? undefined,
    }),
  };
}
