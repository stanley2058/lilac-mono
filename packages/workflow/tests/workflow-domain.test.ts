import { describe, expect, it } from "bun:test";

import {
  canTransitionWorkflowOperation,
  canTransitionWorkflowRun,
  canTransitionWorkflowTrigger,
  canTransitionWorkflowWait,
  normalizeWorkflowResourcePolicyResult,
  workflowRevisionSchema,
  workflowRunSchema,
} from "../src/workflow-domain";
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
