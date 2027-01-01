import { describe, expect, it } from "bun:test";

import {
  canTransitionWorkflowOperation,
  canTransitionWorkflowRun,
  canTransitionWorkflowTrigger,
  canTransitionWorkflowWait,
  normalizeWorkflowResourcePolicyResult,
  workflowCompletionTargetSchema,
  workflowRevisionSchema,
  workflowRunSchema,
} from "../src/workflow-domain";
import { buildSubagentDelegationRegistration } from "../src/subagent-delegation";
import { run } from "./helpers/workflow-records";
import { workflowSourceArtifactReferenceForTest } from "./workflow-test-blob-store";

function normalizeWorkflowResourcePolicy(input: unknown) {
  const result = normalizeWorkflowResourcePolicyResult(input);
  if (result.status === "error") throw result.error;
  return result.value;
}

const HASH = "a".repeat(64);

function resources() {
  return {
    agents: {
      maxConcurrent: 2,
      maxTotal: 8,
    },
    maxNestingDepth: 4,
    operationIdleTimeoutMs: 10_000,
    waits: ["sleep", "reply", "sleep"] as const,
  };
}

describe("durable workflow domain", () => {
  it("keeps nested subagent sessions stable and readable beyond depth 64", () => {
    let sessionId = "root";
    const sessions = new Set<string>();
    for (let depth = 1; depth <= 65; depth++) {
      const input = {
        ctx: { sessionId, requestId: `request-${depth}`, requestClient: "unknown" },
        toolCallId: "tool",
        mode: "deferred",
        profile: "full",
        sessionName: "audit",
        task: "review",
        idleTimeoutMs: 60_000,
        depth,
      } as const;
      const child = buildSubagentDelegationRegistration(input);
      if (depth === 1) expect(child.childSessionId).toBe("sub:root:named:audit");
      expect(buildSubagentDelegationRegistration(input).childSessionId).toBe(child.childSessionId);
      workflowCompletionTargetSchema.parse({
        kind: "live_parent",
        parentRequestId: child.parentRequestId,
        parentSessionId: child.parentSessionId,
        parentRequestClient: input.ctx.requestClient,
        parentToolCallId: child.parentToolCallId,
        childRequestId: child.childRequestId,
        childSessionId: child.childSessionId,
        profile: child.profile,
        sessionName: child.sessionName,
        depth: child.depth,
        reasoning: null,
        fallbackToSurface: false,
        fallbackProgressTarget: null,
      });
      sessionId = child.childSessionId;
      sessions.add(sessionId);
    }
    expect(sessions.size).toBe(65);
  });

  it("normalizes durability controls and enforces resource invariants", () => {
    const normalized = normalizeWorkflowResourcePolicy(resources());
    expect(normalized.agents).toEqual({ maxConcurrent: 2, maxTotal: 8 });
    expect(normalized.waits).toEqual(["reply", "sleep"]);
    expect(() =>
      workflowRevisionSchema.parse({
        revisionId: "invalid",
        canonicalProjectId: "project-1",
        canonicalWorkspaceRoot: "/workspace",
        scope: "project",
        normalizedPath: "audit.js",
        name: "audit",
        snapshotArtifact: workflowSourceArtifactReferenceForTest("artifact-1"),
        sourceSha256: HASH,
        inputSchemaSha256: HASH,
        resourcePolicySha256: HASH,
        metadata: { name: "audit", description: "Audit" },
        inputSchema: {},
        resources: resources(),
        limits: {
          maxSourceBytes: 1,
          maxInputBytes: 1,
          maxOperationOutputBytes: 1,
          maxResultBytes: 1,
        },
        runtimeVersion: "v1",
        createdAt: 1,
      }),
    ).toThrow("sorted and unique");

    expect(() =>
      normalizeWorkflowResourcePolicy({
        ...resources(),
        agents: { ...resources().agents, tools: ["read"] },
      }),
    ).toThrow("Unrecognized key");
    expect(() =>
      normalizeWorkflowResourcePolicy({
        ...resources(),
        agents: { ...resources().agents, maxConcurrent: 9 },
      }),
    ).toThrow("maxConcurrent");
  });

  it("rejects unknown fields on a persisted entity", () => {
    expect(workflowRunSchema.safeParse(run()).success).toBe(true);
    expect(workflowRunSchema.safeParse({ ...run(), unexpected: true }).success).toBe(false);
  });

  it("defines legal, terminal, and idempotent state transitions", () => {
    expect(canTransitionWorkflowRun("queued", "running")).toBe(true);
    expect(canTransitionWorkflowRun("queued", "succeeded")).toBe(false);
    expect(canTransitionWorkflowRun("succeeded", "running")).toBe(false);
    expect(canTransitionWorkflowRun("running", "running")).toBe(true);
    expect(canTransitionWorkflowOperation("failed", "queued")).toBe(true);
    expect(canTransitionWorkflowOperation("succeeded", "queued")).toBe(false);
    expect(canTransitionWorkflowWait("claimed", "pending")).toBe(true);
    expect(canTransitionWorkflowWait("resolved", "pending")).toBe(false);
    expect(canTransitionWorkflowTrigger("paused", "active")).toBe(true);
    expect(canTransitionWorkflowTrigger("cancelled", "active")).toBe(false);
  });
});
