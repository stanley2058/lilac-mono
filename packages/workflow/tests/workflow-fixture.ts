import type { DurableWorkflowStore } from "../src/durable-workflow-store";
import type { WorkflowOperation, WorkflowRun } from "../src/workflow-domain";
import { canonicalJsonSha256 } from "../src/workflow-definition";
import { normalizeWorkflowResourcePolicy } from "./workflow-store-test-helpers";
import * as records from "./helpers/workflow-records";

export function seedNativeWorkflowRun(
  workflows: DurableWorkflowStore,
  options: {
    id: string;
    name: string;
    state: WorkflowRun["state"];
    threadId?: string;
    platform?: "discord";
    createdAt: number;
    completed?: number;
    total?: number;
    result?: WorkflowRun["result"];
    detail?: string;
  },
) {
  const resources = normalizeWorkflowResourcePolicy({
    // Seeding stops at the run's agent cap, so the cap covers every seeded step.
    agents: { maxConcurrent: 2, maxTotal: Math.max(4, options.total ?? 0) },
    maxNestingDepth: 4,
    operationIdleTimeoutMs: 10000,
    waits: [],
  });
  const base = records.revision(`revision-${options.id}`);
  const revision = {
    ...base,
    canonicalProjectId: "native-workflow-view",
    normalizedPath: `${options.id}.js`,
    name: options.name,
    resourcePolicySha256: canonicalJsonSha256({ resources, limits: base.limits }),
    metadata: { name: options.name, description: options.name },
    resources,
    createdAt: options.createdAt,
  };
  workflows.createRevision(revision);
  const terminal = ["succeeded", "failed", "cancelled"].includes(options.state);
  const channelId = options.threadId ?? (options.platform ? "external-channel" : undefined);
  const run: WorkflowRun = {
    ...records.run(`wfrun:${options.id}`, revision.revisionId),
    state: "running",
    origin: {
      requestId: `request-${options.id}`,
      sessionId: channelId ?? `session-${options.id}`,
      client: options.threadId ? "native" : (options.platform ?? null),
      userId: "owner",
      projectCwd: "/workspace",
    },
    completionTarget: channelId ? { kind: "durable_surface" } : { kind: "detached" },
    progressTarget: channelId
      ? {
          platform: options.threadId ? "native" : options.platform!,
          channelId,
          replyToMessageId: null,
        }
      : null,
    claimedBy: "test-worker",
    claimedAt: options.createdAt,
    createdAt: options.createdAt,
    startedAt: options.createdAt,
    updatedAt: options.createdAt,
  };
  workflows.createRun(run);
  const unfinishedState = terminal ? "cancelled" : "queued";
  for (let index = 0; index < (options.total ?? 0); index += 1) {
    const done = index < (options.completed ?? 0);
    const operation: WorkflowOperation = {
      ...records.operation(run.runId, `agent-${index}`),
      label: `Step ${index + 1}`,
      state: done ? "succeeded" : unfinishedState,
      requestId: `wfr:${options.id}:agent-${index}:0`,
      createdAt: options.createdAt,
      startedAt: done || terminal ? options.createdAt : null,
      updatedAt: options.createdAt,
      terminalAt: done || terminal ? options.createdAt : null,
    };
    if (!workflows.createOperation(operation, "test-worker"))
      throw new Error("Could not seed workflow operation");
  }
  // Operations can only be added to a claimed running run, so move to the final state last.
  if (options.state !== "running")
    workflows.transitionRun({
      runId: run.runId,
      from: "running",
      to: options.state,
      now: options.createdAt + 60_000,
      detail: options.detail,
      result: options.result,
    });
  return run;
}
