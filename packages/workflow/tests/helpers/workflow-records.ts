import { canonicalJsonSha256, WORKFLOW_RUNTIME_VERSION } from "../../src/workflow-definition";
import type { WorkflowOperation, WorkflowRevision, WorkflowRun } from "../../src/workflow-domain";
import { normalizeWorkflowResourcePolicy } from "../workflow-store-test-helpers";
import { workflowSourceArtifactReferenceForTest } from "../workflow-test-blob-store";

export function revision(id = "revision-1"): WorkflowRevision {
  const resources = normalizeWorkflowResourcePolicy({
    agents: { maxConcurrent: 2, maxTotal: 8 },
    maxNestingDepth: 4,
    operationIdleTimeoutMs: 10000,
    waits: ["reply", "sleep"],
  });
  const limits = {
    maxSourceBytes: 10000,
    maxInputBytes: 10000,
    maxOperationOutputBytes: 10000,
    maxResultBytes: 10000,
  };
  return {
    revisionId: id,
    canonicalProjectId: "project-1",
    canonicalWorkspaceRoot: "/workspace",
    scope: "project",
    normalizedPath: "audit.js",
    name: "audit",
    snapshotArtifact: workflowSourceArtifactReferenceForTest(`artifact-${id}`),
    sourceSha256: "a".repeat(64),
    inputSchemaSha256: "b".repeat(64),
    resourcePolicySha256: canonicalJsonSha256({ resources, limits }),
    metadata: { name: "audit", description: "Audit the project" },
    inputSchema: { type: "object", additionalProperties: false },
    resources,
    limits,
    runtimeVersion: WORKFLOW_RUNTIME_VERSION,
    createdAt: 10,
  };
}
export function run(id = "run-1", revisionId = "revision-1"): WorkflowRun {
  return {
    runId: id,
    revisionId,
    state: "queued",
    inputSchemaSnapshot: { type: "object", additionalProperties: false },
    args: {},
    argsSha256: canonicalJsonSha256({}),
    origin: {
      requestId: "request-1",
      sessionId: "session-1",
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
    createdAt: 10,
    startedAt: null,
    updatedAt: 10,
    terminalAt: null,
  };
}
export function operation(runId: string, operationId: string): WorkflowOperation {
  const input = { prompt: "inspect", options: { profile: "general", cwd: "/workspace" } };
  return {
    runId,
    operationId,
    callSiteId: `call-${operationId}`,
    parentOperationId: null,
    phase: null,
    label: null,
    kind: "agent",
    input,
    inputSha256: canonicalJsonSha256(input),
    state: "queued",
    attempt: 0,
    requestId: null,
    output: null,
    resultArtifact: null,
    error: null,
    usage: null,
    claimedBy: null,
    claimedAt: null,
    createdAt: 11,
    startedAt: null,
    updatedAt: 11,
    terminalAt: null,
  };
}
