import type { DurableWorkflowStore } from "../../src/durable-workflow-store";
import { canonicalJsonSha256 } from "../../src/workflow-definition";
import type { WorkflowTrigger } from "../../src/workflow-domain";
import { revision } from "./workflow-records";

export function createRevision(store: DurableWorkflowStore): void {
  store.createRevision({ ...revision(), createdAt: 1 });
}
export function trigger(): WorkflowTrigger {
  return {
    triggerId: "trigger-1",
    revisionId: "revision-1",
    state: "active",
    definition: { kind: "timestamp", at: 100 },
    args: {},
    argsSha256: canonicalJsonSha256({}),
    schedulingPolicy: { skipMissed: true, overlap: "coalesce" },
    origin: {
      requestId: "request-owner",
      sessionId: "channel-1",
      client: "discord",
      userId: "owner-1",
      projectCwd: "/workspace",
    },
    completionTarget: { kind: "detached" },
    progressTarget: null,
    nextFireAt: 100,
    lastFireAt: null,
    lastRunId: null,
    claimedBy: null,
    claimedAt: null,
    createdAt: 1,
    updatedAt: 1,
  };
}
