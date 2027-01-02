import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import type { WorkflowRevision } from "@stanley2058/lilac-workflow/workflow-domain";
import {
  loadWorkflowProduction,
  loadWorkflowTool,
  type Production,
  type WorkflowProduction,
  type WorkflowToolProduction,
} from "../production";
import type { CoreExtension, ExtendCore } from "./core-extension";

type Tool = InstanceType<WorkflowToolProduction["tool"]["ProgrammaticWorkflow"]>;
export type WorkflowToolSetup = {
  readonly production: Pick<WorkflowProduction, "triggers"> & WorkflowToolProduction;
  /** How many runs Core allows at once. */
  readonly maxActiveRuns: number;
};

export async function loadWorkflowToolProduction(
  production: Production,
): Promise<WorkflowToolSetup["production"]> {
  const { triggers } = await loadWorkflowProduction(production);
  return { triggers, ...(await loadWorkflowTool(production)) };
}

/** The source that Core has stored for a revision, as its engine reads it. */
export async function readSource(
  { artifacts }: Pick<WorkflowToolProduction, "artifacts">,
  blobStore: BlobStore,
  { snapshotArtifact, limits }: WorkflowRevision,
): Promise<string> {
  const source = await artifacts.readWorkflowSourceArtifact({
    blobStore,
    reference: snapshotArtifact,
    maxBytes: limits.maxSourceBytes,
  });
  if (source.isErr()) throw source.error;
  return source.value;
}

/**
 * The tool with which users and agents start and stop workflows, and a scheduler with the same limit, as
 * `create-core-runtime.ts` and the plugin of the tool build them.
 */
export async function startWorkflowTool(
  { bus, workflows, blobStore, directory, pipeline, fatal }: Parameters<ExtendCore>[0],
  { production, maxActiveRuns }: WorkflowToolSetup,
): Promise<{ readonly tool: Tool; readonly parts: NonNullable<CoreExtension["parts"]> }> {
  const own = { bus, store: workflows, getMaxActiveRuns: () => maxActiveRuns };
  const tool = new production.tool.ProgrammaticWorkflow({
    ...own,
    dataDir: directory,
    blobStore,
    // Core creates the cards after its tools.
    get progressCards() {
      return pipeline.workflowProgress ?? undefined;
    },
  });
  await tool.init();
  const createTriggers = () =>
    new production.triggers.WorkflowTriggerScheduler({
      ...own,
      reportFatalPanic: fatal,
      progressCards: pipeline.workflowProgress ?? undefined,
    });
  return { tool, parts: { createTriggers } };
}
