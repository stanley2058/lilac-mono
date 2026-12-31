import path from "node:path";
import type { ToolSet } from "ai";
import type { CoreToolPluginManager } from "../../../../src/plugins";
import type { Generation } from "../../engine/simulation";
import type { CoreExtension, ExtendCore } from "../core-extension";
import type { Editing } from "./plan";
import type { ToolProduction } from "./production";
import { attachmentLifecycle, startToolServer, type ToolServer } from "./server";
import type { EquippedRun } from "./steps";
import { createSubagentParts, type SubagentSetup } from "./subagents";

export const JOB_DB = "background-jobs.db";

/** Adds the simulated tools to those of Core, and chooses how the model changes files. */
function withSimulated(
  manager: CoreToolPluginManager,
  simulated: ToolSet,
  editing: Editing,
  onRun: (run: Omit<EquippedRun, "generation">) => void,
): CoreToolPluginManager {
  const names = Object.keys(simulated);
  return {
    ...manager,
    async buildLevel1ToolsetResult(params) {
      const { requestId, safetyMode } = params.requestContext ?? {};
      if (requestId) onRun({ requestId, isRestricted: safetyMode === "restricted" });
      const built = await manager.buildLevel1ToolsetResult({
        ...params,
        ...(params.editingToolMode === "none"
          ? {}
          : { editingToolMode: editing === "patch" ? "apply_patch" : "edit_file" }),
      });
      return built.map((toolset) => ({
        ...toolset,
        tools: { ...toolset.tools, ...simulated },
        directToolNames: new Set([...toolset.directToolNames, ...names]),
        genericOutputNormalizerBypassTools: new Set([
          ...toolset.genericOutputNormalizerBypassTools,
          ...names,
        ]),
      }));
    },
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
  let manager!: CoreToolPluginManager;
  let server!: ToolServer;
  return {
    parts: {
      toolServer: {
        port: 0,
        create(surfaces) {
          manager = production.plugins.createCoreToolPluginManager({
            dataDir: directory,
            runtime: {
              bus: core.bus,
              blobStore,
              config,
              toolResultArtifacts,
              jobs,
              transcriptStore: core.transcripts,
              durableWorkflowStore: core.workflows,
              surfaceAdapterResolver: surfaces.adapterResolver(),
              subagentSnapshots: () => pipeline.agentRunner ?? undefined,
              attachmentOutputLifecycle: attachmentLifecycle(production, core.coordinator),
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
    },
    equip: (simulated) => ({
      pluginManager: withSimulated(manager, simulated, editing, (run) =>
        input.runs.push({ ...run, generation }),
      ),
      toolResultArtifacts,
      cwd: workspace,
      resolveDiscordSessionContext(sessionId) {
        const sessions = Reflect.get(core.adapter, "store") as {
          getSession(id: string): {
            readonly parent_channel_id: string | null;
            readonly guild_id: string | null;
          } | null;
        };
        const session = sessions.getSession(sessionId);
        return session
          ? { parentChannelId: session.parent_channel_id, guildId: session.guild_id }
          : undefined;
      },
      ...server.authority,
      workflowSubagentDispatcher: pipeline.subagentDispatcher ?? undefined,
    }),
  };
}
