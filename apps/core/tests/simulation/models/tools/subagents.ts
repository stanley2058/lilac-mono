import type { ToolResultArtifactStore } from "@stanley2058/lilac-tool-results/core-artifact-store";
import type { WorkflowRun } from "@stanley2058/lilac-workflow/workflow-domain";
import path from "node:path";
import type { RequestPipelineParts } from "../../../../src/runtime/request-pipeline-start";
import type { Production } from "../../production";
import type { ExtendCore } from "../core-extension";

type CoreContext = Parameters<ExtendCore>[0];

export type SubagentProduction = {
  readonly eventBus: Production["eventBus"];
  readonly dispatcher: typeof import("@stanley2058/lilac-workflow/workflow-subagent-dispatcher");
  readonly liveParents: typeof import("@stanley2058/lilac-workflow/workflow-live-parent-bridge");
  readonly artifacts: typeof import("@stanley2058/lilac-workflow/workflow-artifact-store");
};

export type SubagentSetup = {
  readonly production: SubagentProduction;
  /** How many workflow runs Core allows at once. Each subagent is one. */
  readonly maxActiveRuns: number;
};

export async function loadSubagentProduction({
  root,
  eventBus,
}: Production): Promise<SubagentProduction> {
  const core = path.join(root, "apps/core");
  const workflow = (name: string) =>
    import(Bun.resolveSync(`@stanley2058/lilac-workflow/${name}`, core));
  return {
    eventBus,
    dispatcher: await workflow("workflow-subagent-dispatcher"),
    liveParents: await workflow("workflow-live-parent-bridge"),
    artifacts: await workflow("workflow-artifact-store"),
  };
}

/** What starts subagents and what tells their parents of them, as `create-core-runtime.ts` builds both. */
export function createSubagentParts(
  { bus, workflows, requests, blobStore, directory, fatal }: CoreContext,
  { production, maxActiveRuns }: SubagentSetup,
  { toolResultArtifacts }: { readonly toolResultArtifacts: ToolResultArtifactStore },
): Pick<RequestPipelineParts, "createLiveParents" | "createSubagentDispatcher"> {
  const { EvtWorkflowRunChanged, EvtWorkflowResultReady } = production.eventBus.lilacEventTypes;
  const idsOf = ({ runId, revisionId }: WorkflowRun) => ({ runId, revisionId, ts: Date.now() });
  return {
    createLiveParents: () =>
      new production.liveParents.WorkflowLiveParentBridge({
        bus,
        store: workflows,
        subscriptionId: "live-parents",
        unfinishedRequestIds: () => requests.listUnfinishedRequestIds(),
        blobStore,
        toolResultArtifacts,
        reportFatalError: fatal,
      }),
    createSubagentDispatcher: () =>
      production.dispatcher.WorkflowSubagentDispatcher.create({
        store: workflows,
        dataDir: directory,
        blobStore,
        toolResultArtifacts,
        getMaxActiveRuns: () => maxActiveRuns,
        async onRunCreated(run) {
          const data = { ...idsOf(run), state: run.state };
          const published = await bus.publish(EvtWorkflowRunChanged, data);
          if (published.isErr()) throw published.error;
        },
        async onRunCancelled(run, previousState) {
          const detail = run.terminalDetail ?? undefined;
          const state = "cancelled" as const;
          const changed = { ...idsOf(run), state, previousState, detail };
          const told = await bus.publish(EvtWorkflowRunChanged, changed);
          if (told.isErr()) throw told.error;
          const ended = { ...idsOf(run), state, summary: detail };
          const published = await bus.publish(EvtWorkflowResultReady, ended);
          if (published.isErr()) throw published.error;
        },
      }),
  };
}
