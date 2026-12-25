import type { DurableWorkflowStore } from "../../src/durable-workflow-store";
import { canonicalJsonSha256, sha256 } from "../../src/workflow-definition";
import type { WorkflowWait } from "../../src/workflow-domain";
import { normalizeWorkflowResourcePolicy } from "../workflow-store-test-helpers";
import { workflowArtifactReferenceForTest } from "../workflow-test-blob-store";

export function replyMatch(
  overrides: Partial<Extract<WorkflowWait["match"], { kind: "reply" }>> = {},
): WorkflowWait["match"] {
  return {
    kind: "reply",
    platform: "discord",
    channelId: "channel-1",
    messageId: null,
    fromUserId: "user-1",
    ...overrides,
  };
}

export function pendingWait(
  overrides: Partial<WorkflowWait> & Pick<WorkflowWait, "match">,
): WorkflowWait {
  const { match, dueAt = null, createdAt = 3 } = overrides;
  return {
    runId: "run-1",
    operationId: "wait-1",
    state: "pending",
    matchKey: match.kind === "sleep" ? `sleep:${dueAt}` : `${match.platform}:${match.channelId}`,
    dueAt,
    deadlineAt: null,
    resolverCursor: null,
    result: null,
    resolvedBy: null,
    claimedBy: null,
    claimedAt: null,
    createdAt,
    updatedAt: createdAt,
    resolvedAt: null,
    ...overrides,
  };
}

export function createRunAndWait(
  store: DurableWorkflowStore,
  input: {
    runId: string;
    operationId: string;
    wait: Omit<WorkflowWait, "runId" | "operationId">;
  },
): void {
  const revisionId = `revision-${input.runId}`;
  store.createInvocation({
    revision: {
      revisionId,
      canonicalProjectId: "project-1",
      canonicalWorkspaceRoot: "/workspace",
      scope: "project",
      normalizedPath: `${input.runId}.js`,
      name: input.runId,
      snapshotArtifact: workflowArtifactReferenceForTest(`workflow-source:${sha256(input.runId)}`),
      sourceSha256: sha256(input.runId),
      inputSchemaSha256: "a".repeat(64),
      resourcePolicySha256: "b".repeat(64),
      metadata: { name: input.runId, description: "Wait test" },
      inputSchema: { type: "object", additionalProperties: false },
      resources: normalizeWorkflowResourcePolicy({
        agents: {
          maxConcurrent: 1,
          maxTotal: 1,
        },
        maxNestingDepth: 2,
        operationIdleTimeoutMs: 10000,
        waits: ["reply", "sleep"],
      }),
      limits: {
        maxSourceBytes: 10000,
        maxInputBytes: 10000,
        maxOperationOutputBytes: 10000,
        maxResultBytes: 10000,
      },
      runtimeVersion: "lilac-workflow-js-v4",
      createdAt: 1,
    },
    run: {
      runId: input.runId,
      revisionId,
      state: "queued",
      inputSchemaSnapshot: { type: "object", additionalProperties: false },
      args: {},
      argsSha256: canonicalJsonSha256({}),
      origin: {
        requestId: "origin-1",
        sessionId: "channel-1",
        client: "discord",
        userId: "user-1",
        projectCwd: "/workspace",
      },
      completionTarget: { kind: "detached" },
      progressTarget: null,
      terminalDetail: null,
      result: null,
      resultArtifact: null,
      claimedBy: null,
      claimedAt: null,
      createdAt: 1,
      startedAt: null,
      updatedAt: 1,
      terminalAt: null,
    },
  });
  store.tryClaimRun({ runId: input.runId, claimerId: "engine", now: 3 });
  store.createOperation(
    {
      runId: input.runId,
      operationId: input.operationId,
      callSiteId: `site-${input.operationId}`,
      parentOperationId: null,
      phase: null,
      label: "wait",
      kind: "wait",
      input: {},
      inputSha256: canonicalJsonSha256({}),
      state: "blocked",
      attempt: 0,
      requestId: null,
      output: null,
      resultArtifact: null,
      error: null,
      usage: null,
      claimedBy: null,
      claimedAt: null,
      createdAt: 3,
      startedAt: 3,
      updatedAt: 3,
      terminalAt: null,
    },
    "engine",
  );
  store.createWait({ ...input.wait, runId: input.runId, operationId: input.operationId }, "engine");
}
export async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for resolver");
    // test-wait-justification: polls for resolver work performed by its independently scheduled bus consumer
    await Bun.sleep(5);
  }
}
