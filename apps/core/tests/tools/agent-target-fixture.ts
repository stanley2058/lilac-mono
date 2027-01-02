import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseCoreConfigV3ToUniversal } from "@stanley2058/lilac-utils";
import type { Level1ExecutionRequestContext } from "@stanley2058/lilac-plugin-runtime";

import type { RegisteredSurfacePlatform } from "@stanley2058/lilac-surface-contracts/types";
import { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import {
  canonicalJsonSha256,
  sha256,
  WORKFLOW_RUNTIME_VERSION,
} from "@stanley2058/lilac-workflow/workflow-definition";
import type {
  WorkflowOperation,
  WorkflowRevision,
  WorkflowRun,
} from "@stanley2058/lilac-workflow/workflow-domain";
import { migratedWorkflowDb } from "../../../../packages/workflow/tests/helpers/migrated-workflow-db";
import { workflowSourceArtifactReferenceForTest } from "../../../../packages/workflow/tests/workflow-test-blob-store";

export const CONFIG = parseCoreConfigV3ToUniversal({ configVersion: 3 });
// The catalog lists claude-code only where its credentials exist, so CI pins it.
CONFIG.models.catalog = { providers: { "claude-code": "enabled" } };
export const PARENT_SESSION = "native:parent-thread";

export function primaryContext(
  overrides: Partial<Level1ExecutionRequestContext<RegisteredSurfacePlatform>> = {},
): Level1ExecutionRequestContext<RegisteredSurfacePlatform> {
  return {
    requestId: "native:parent-thread:turn-2",
    requestDeliveryId: "delivery",
    sessionId: PARENT_SESSION,
    requestClient: "native",
    subagentDepth: 0,
    subagentProfile: "primary",
    serverOwnedRequest: true,
    requestInitiator: { platform: "native", userId: "owner" },
    requestInitiatorSessionId: PARENT_SESSION,
    ...overrides,
  };
}

type SeedRunInput = {
  id: string;
  subagent?: {
    parentSessionId: string;
    parentRequestId?: string;
    sessionName?: string;
    title?: string;
    model?: string;
  };
  finished?: { result: string };
  queued?: boolean;
  origin?: Partial<WorkflowRun["origin"]>;
  createdAt?: number;
};

export function createTargetFixture() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "lilac-targets-")));
  const store = new DurableWorkflowStore(migratedWorkflowDb(path.join(dir, "workflow.sqlite")));
  const projectId = `project:${sha256(dir)}`;

  function seedRun(input: SeedRunInput) {
    const now = input.createdAt ?? Date.now();
    const resources: WorkflowRevision["resources"] = {
      agents: { maxConcurrent: 1, maxTotal: 1 },
      maxNestingDepth: 1,
      operationIdleTimeoutMs: 10_000,
      waits: [],
    };
    const limits: WorkflowRevision["limits"] = {
      maxSourceBytes: 10_000,
      maxInputBytes: 10_000,
      maxOperationOutputBytes: 10_000,
      maxResultBytes: 10_000,
    };
    store.createRevision({
      revisionId: `revision-${input.id}`,
      canonicalProjectId: projectId,
      canonicalWorkspaceRoot: dir,
      scope: "project",
      normalizedPath: `${input.id}.js`,
      name: input.subagent ? "subagent-delegate" : "nightly-report",
      snapshotArtifact: workflowSourceArtifactReferenceForTest(input.id),
      sourceSha256: "a".repeat(64),
      inputSchemaSha256: "b".repeat(64),
      resourcePolicySha256: canonicalJsonSha256({ resources, limits }),
      metadata: { name: "run", description: "Test run" },
      inputSchema: { type: "object", additionalProperties: false },
      resources,
      limits,
      runtimeVersion: WORKFLOW_RUNTIME_VERSION,
      createdAt: now,
    });
    const subagent = input.subagent;
    const sessionName = subagent?.sessionName ?? "full-abc123";
    const runId = subagent ? `wfrun:subagent:${input.id}` : `wfrun:${input.id}`;
    const run: WorkflowRun = {
      runId,
      revisionId: `revision-${input.id}`,
      state: input.queued ? "queued" : "running",
      inputSchemaSnapshot: {},
      args: {},
      argsSha256: canonicalJsonSha256({}),
      origin: {
        requestId: "parent-request",
        sessionId: PARENT_SESSION,
        client: "native",
        userId: "owner",
        projectCwd: dir,
        ...input.origin,
      },
      completionTarget: subagent
        ? {
            kind: "live_parent",
            parentRequestId: subagent.parentRequestId ?? "parent-request",
            parentSessionId: subagent.parentSessionId,
            parentRequestClient: "native",
            parentToolCallId: `spawn-${input.id}`,
            childRequestId: `child-${input.id}`,
            childSessionId: `sub:${subagent.parentSessionId}:named:${sessionName}`,
            profile: "full",
            sessionName,
            ...(subagent.model ? { model: subagent.model } : {}),
            ...(subagent.title ? { title: subagent.title } : {}),
            depth: 1,
            reasoning: null,
            fallbackToSurface: false,
            fallbackProgressTarget: null,
            deferredDelivery: true,
          }
        : { kind: "detached" },
      progressTarget: null,
      terminalDetail: null,
      result: null,
      resultArtifact: null,
      claimedBy: "test-worker",
      claimedAt: now,
      createdAt: now,
      startedAt: now,
      updatedAt: now,
      terminalAt: null,
    };
    store.createRun(run);
    const childSessionId =
      run.completionTarget.kind === "live_parent" ? run.completionTarget.childSessionId : "";
    if (input.queued) return { runId, requestId: "", childSessionId };
    const operation: WorkflowOperation = {
      runId,
      operationId: "agent",
      callSiteId: "agent",
      parentOperationId: null,
      phase: null,
      label: "subagent full",
      kind: "agent",
      input: { prompt: "Research", options: { profile: "full", cwd: dir } },
      inputSha256: "c".repeat(64),
      state: input.finished ? "succeeded" : "running",
      attempt: 0,
      requestId: `wfr:${input.id}:agent:0`,
      output: null,
      resultArtifact: null,
      error: null,
      usage: null,
      claimedBy: "test-worker",
      claimedAt: now,
      createdAt: now,
      startedAt: now,
      updatedAt: now,
      terminalAt: input.finished ? now : null,
    };
    if (!store.createOperation(operation, "test-worker"))
      throw new Error("Could not seed operation");
    const dispatched =
      input.finished !== undefined ||
      store.authorizeAgentDispatch({
        requestId: `wfr:${input.id}:agent:0`,
        runId,
        operationId: "agent",
        runOwnerId: "test-worker",
        sessionId: childSessionId || `workflow:${runId}:agent`,
        platform: "unknown",
        policy: {
          runId,
          operationId: "agent",
          dispatchEpoch: sha256(input.id).slice(0, 32),
          profile: "full",
          model: null,
          reasoning: null,
          resolvedModelRequest: {
            spec: "provider/model",
            provider: "provider",
            modelId: "model",
            reasoningDisplay: "simple",
          },
          cwd: dir,
          originSession: {
            requestId: run.origin.requestId,
            sessionId: run.origin.sessionId,
            client: run.origin.client,
            userId: run.origin.userId,
          },
        },
        now,
      }) !== null;
    if (!dispatched) throw new Error("Could not seed dispatch");
    if (input.finished)
      store.transitionRun({
        runId,
        from: "running",
        to: "succeeded",
        now,
        result: input.finished.result,
      });
    return { runId, requestId: operation.requestId!, childSessionId };
  }

  return {
    dir,
    store,
    seedRun,
    close: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
