import type {
  WorkflowRevision,
  WorkflowRun,
  WorkflowTrigger,
} from "@stanley2058/lilac-workflow/workflow-domain";
import type { WorkflowProduction } from "../../production";
import { DEFAULT_AGENTS, planSource, type Plan } from "./plans";

const MINUTE_MS = 60_000;
export const CHANNEL = "channel-1";
export const USER = "user-1";

/** A run as the tool stores it, for a scenario that starts one without the tool. */
export function invocationRecords(
  { definition, domain }: WorkflowProduction,
  plan: Plan,
  now: number,
  // Longer than a case, so a lost agent shows as a run that never ends and a frozen process times nothing out.
  { idleTimeoutMs = 60 * MINUTE_MS } = {},
) {
  const { canonicalJsonSha256, sha256, WORKFLOW_RUNTIME_VERSION } = definition;
  const resources = domain.normalizeWorkflowResourcePolicyResult({
    agents: DEFAULT_AGENTS,
    maxNestingDepth: 4,
    operationIdleTimeoutMs: idleTimeoutMs,
    waits: ["reply", "sleep"],
  });
  if (resources.isErr()) throw resources.error;
  const inputSchema = { type: "object", additionalProperties: false };
  const limits = {
    maxSourceBytes: 100_000,
    maxInputBytes: 10_000,
    maxOperationOutputBytes: 10_000,
    maxResultBytes: 10_000,
  };
  const sourceSha256 = sha256(planSource(plan, { idleTimeoutMs }));
  const workspace = "/workspace";
  const revision: WorkflowRevision = {
    revisionId: "revision-1",
    canonicalProjectId: "project-1",
    canonicalWorkspaceRoot: workspace,
    scope: "project",
    normalizedPath: "simulated.js",
    name: "simulated",
    snapshotArtifact: {
      artifactId: `workflow-source:${sourceSha256}`,
      blobRef: {
        version: 1,
        objectId: `b1_${sourceSha256.slice(0, 32)}`,
        sha256: sourceSha256,
        byteLength: 0,
      },
    },
    sourceSha256,
    inputSchemaSha256: canonicalJsonSha256(inputSchema),
    resourcePolicySha256: canonicalJsonSha256({ resources: resources.value, limits }),
    metadata: { name: "simulated", description: "Simulated" },
    inputSchema,
    resources: resources.value,
    limits,
    runtimeVersion: WORKFLOW_RUNTIME_VERSION,
    createdAt: now,
  };
  const invocation = {
    revisionId: revision.revisionId,
    args: {},
    argsSha256: canonicalJsonSha256({}),
    origin: {
      requestId: "origin-1",
      sessionId: CHANNEL,
      client: "discord" as const,
      userId: USER,
      projectCwd: workspace,
    },
    completionTarget: { kind: "detached" as const },
    progressTarget: null,
    createdAt: now,
    updatedAt: now,
    claimedBy: null,
    claimedAt: null,
  };
  const run: WorkflowRun = {
    ...invocation,
    runId: "run-1",
    state: "queued",
    inputSchemaSnapshot: inputSchema,
    terminalDetail: null,
    result: null,
    resultArtifact: null,
    startedAt: null,
    terminalAt: null,
  };
  const trigger = (definition: WorkflowTrigger["definition"], fireAt: number): WorkflowTrigger => ({
    ...invocation,
    triggerId: "trigger-1",
    state: "active",
    definition,
    schedulingPolicy: { skipMissed: true, overlap: "coalesce" },
    nextFireAt: fireAt,
    lastFireAt: null,
    lastRunId: null,
  });
  return { revision, run, trigger };
}
