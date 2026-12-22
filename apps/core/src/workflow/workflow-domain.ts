import { z } from "zod";
import { blobRefV1Schema, type BlobRefV1 } from "@stanley2058/lilac-blob-storage";
import { MODEL_REASONING_EFFORTS } from "@stanley2058/lilac-utils/core-config/types";
import { isPermissionProfileName } from "@stanley2058/lilac-utils/subagent-profile";
import { Result, TaggedError, type Result as ResultType } from "better-result";

/** Run ids of delegated subagents; other workflow runs use a bare `wfrun:` id. */
export const SUBAGENT_RUN_ID_PREFIX = "wfrun:subagent:";

export const WORKFLOW_MANUAL_RECONCILIATION_DETAIL =
  "Manual reconciliation required: terminal request outcome is ambiguous; cancel this run and create a new run";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

export const jsonObjectSchema = z.record(z.string(), jsonValueSchema);
export type JsonObject = z.infer<typeof jsonObjectSchema>;

const idSchema = z.string().min(1).max(200);
const WORKFLOW_TEXT_MAX_CHARS = 16_384;

export function boundWorkflowText(text: string): string {
  return text.slice(0, WORKFLOW_TEXT_MAX_CHARS);
}

// Cuts instead of rejecting. A long provider error must not make its run or operation unreadable.
const boundedTextSchema = z.string().overwrite(boundWorkflowText);
const timestampSchema = z.number().int().nonnegative();
const nullableTimestampSchema = timestampSchema.nullable();
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const platformSchema = z.enum([
  "discord",
  "github",
  "native",
  "whatsapp",
  "slack",
  "telegram",
  "web",
  "unknown",
]);

/** Legacy role names resolve at dispatch. */
export const workflowAgentProfileSchema = z
  .string()
  .refine(isPermissionProfileName, "profile must name a subagent permission profile");
export const workflowReasoningSchema = z.enum(MODEL_REASONING_EFFORTS);

export function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export const workflowScopeSchema = z.enum(["project", "personal"]);
export type WorkflowScope = z.infer<typeof workflowScopeSchema>;

const workflowResourcePolicyInputSchema = z
  .strictObject({
    agents: z.strictObject({
      maxConcurrent: z.number().int().min(1).max(64),
      maxTotal: z.number().int().min(1).max(10_000),
    }),
    maxNestingDepth: z.number().int().min(1).max(64),
    operationIdleTimeoutMs: z
      .number()
      .int()
      .min(1_000)
      .max(24 * 60 * 60 * 1_000),
    waits: z.array(z.enum(["reply", "sleep"])).max(16),
  })
  .superRefine((profile, ctx) => {
    if (profile.agents.maxConcurrent > profile.agents.maxTotal) {
      ctx.addIssue({
        code: "custom",
        path: ["agents", "maxConcurrent"],
        message: "maxConcurrent cannot exceed maxTotal",
      });
    }
  });

function isSortedUnique(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || values[index - 1]! < value);
}

export const workflowResourcePolicySchema = workflowResourcePolicyInputSchema.superRefine(
  (profile, ctx) => {
    if (!isSortedUnique(profile.waits)) {
      ctx.addIssue({
        code: "custom",
        path: ["waits"],
        message: "waits must be sorted and unique",
      });
    }
  },
);
export type WorkflowResourcePolicy = z.infer<typeof workflowResourcePolicySchema>;

export class WorkflowResourcePolicyInvalid extends TaggedError("WorkflowResourcePolicyInvalid")<{
  readonly message: string;
}> {}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareCodeUnits);
}

export function normalizeWorkflowResourcePolicyResult(
  input: unknown,
): ResultType<WorkflowResourcePolicy, WorkflowResourcePolicyInvalid> {
  const parsed = workflowResourcePolicyInputSchema.safeParse(input);
  if (!parsed.success) {
    return Result.err(
      new WorkflowResourcePolicyInvalid({
        message: parsed.error.issues[0]?.message ?? "Workflow resource policy is invalid",
      }),
    );
  }
  const normalized = workflowResourcePolicySchema.safeParse({
    ...parsed.data,
    waits: sortedUnique(parsed.data.waits),
  });
  if (!normalized.success) {
    return Result.err(
      new WorkflowResourcePolicyInvalid({
        message: normalized.error.issues[0]?.message ?? "Workflow resource policy is invalid",
      }),
    );
  }
  return Result.ok(normalized.data);
}

export const workflowLimitsSchema = z.strictObject({
  maxSourceBytes: z.number().int().positive(),
  maxInputBytes: z.number().int().positive(),
  maxOperationOutputBytes: z.number().int().positive(),
  maxResultBytes: z.number().int().positive(),
});
export type WorkflowLimits = z.infer<typeof workflowLimitsSchema>;

export const workflowMetadataSchema = z.strictObject({
  name: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(64),
  description: z.string().min(1).max(2_000),
});
export type WorkflowMetadata = z.infer<typeof workflowMetadataSchema>;

export const workflowRevisionIdentitySchema = z.strictObject({
  canonicalProjectId: idSchema,
  canonicalWorkspaceRoot: z.string().min(1).max(4_096),
  scope: workflowScopeSchema,
  normalizedPath: z.string().min(1).max(1_024),
  sourceSha256: sha256Schema,
  inputSchemaSha256: sha256Schema,
  resourcePolicySha256: sha256Schema,
  runtimeVersion: z.string().min(1).max(100),
});
export type WorkflowRevisionIdentity = z.infer<typeof workflowRevisionIdentitySchema>;

export const workflowArtifactIdSchema = z
  .string()
  .regex(/^workflow-(?:source|value):[a-f0-9]{64}$/u);

export const workflowArtifactReferenceSchema = z.strictObject({
  artifactId: workflowArtifactIdSchema,
  blobRef: blobRefV1Schema.refine((value) => value.expiresAt === undefined, {
    message: "Workflow artifact blobs must use durable retention",
  }),
});
export type WorkflowArtifactReference = {
  readonly artifactId: string;
  readonly blobRef: BlobRefV1;
};

export const workflowRevisionSchema = workflowRevisionIdentitySchema.extend({
  revisionId: idSchema,
  name: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(64),
  snapshotArtifact: workflowArtifactReferenceSchema,
  metadata: workflowMetadataSchema,
  inputSchema: jsonObjectSchema,
  resources: workflowResourcePolicySchema,
  limits: workflowLimitsSchema,
  createdAt: timestampSchema,
});
export type WorkflowRevision = z.infer<typeof workflowRevisionSchema>;

export const workflowRunStateSchema = z.enum([
  "queued",
  "running",
  "blocked",
  "paused",
  "succeeded",
  "failed",
  "cancelled",
]);
export type WorkflowRunState = z.infer<typeof workflowRunStateSchema>;

export const workflowOriginSessionSchema = z.strictObject({
  requestId: idSchema.nullable(),
  sessionId: idSchema.nullable(),
  client: platformSchema.nullable(),
  userId: idSchema.nullable(),
});
export type WorkflowOriginSession = z.infer<typeof workflowOriginSessionSchema>;

export const workflowRunOriginSchema = workflowOriginSessionSchema.extend({
  projectCwd: z.string().min(1).max(4_096),
});
export type WorkflowRunOrigin = z.infer<typeof workflowRunOriginSchema>;

export const workflowProgressTargetSchema = z.strictObject({
  platform: platformSchema,
  channelId: idSchema,
  replyToMessageId: idSchema.nullable(),
});
export type WorkflowProgressTarget = z.infer<typeof workflowProgressTargetSchema>;

export function sameWorkflowProgressTarget(
  left: WorkflowProgressTarget | null,
  right: WorkflowProgressTarget | null,
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.platform === right.platform &&
    left.channelId === right.channelId &&
    left.replyToMessageId === right.replyToMessageId
  );
}

export const workflowCompletionTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("detached") }),
  z.strictObject({ kind: z.literal("durable_surface") }),
  z.strictObject({
    kind: z.literal("live_parent"),
    parentRequestId: idSchema,
    parentSessionId: idSchema,
    parentRequestClient: platformSchema,
    parentToolCallId: idSchema,
    childRequestId: idSchema,
    childSessionId: idSchema,
    profile: workflowAgentProfileSchema,
    sessionName: idSchema,
    title: z.string().max(80).optional(),
    stableNamedContinuation: z.literal(true).optional(),
    depth: z.number().int().positive().max(64),
    reasoning: z.enum(MODEL_REASONING_EFFORTS).nullable(),
    fallbackToSurface: z.boolean(),
    fallbackProgressTarget: workflowProgressTargetSchema.nullable(),
    deferredDelivery: z.boolean().default(true),
  }),
  z.strictObject({
    kind: z.literal("new_session_request"),
    sessionId: idSchema,
    client: platformSchema,
  }),
]);
export type WorkflowCompletionTarget = z.infer<typeof workflowCompletionTargetSchema>;

export const workflowRunSchema = z.strictObject({
  runId: idSchema,
  revisionId: idSchema,
  state: workflowRunStateSchema,
  inputSchemaSnapshot: jsonObjectSchema,
  args: jsonObjectSchema,
  argsSha256: sha256Schema,
  origin: workflowRunOriginSchema,
  completionTarget: workflowCompletionTargetSchema,
  progressTarget: workflowProgressTargetSchema.nullable(),
  terminalDetail: boundedTextSchema.nullable(),
  result: jsonValueSchema.nullable(),
  resultArtifact: workflowArtifactReferenceSchema.nullable(),
  claimedBy: idSchema.nullable(),
  claimedAt: nullableTimestampSchema,
  createdAt: timestampSchema,
  startedAt: nullableTimestampSchema,
  updatedAt: timestampSchema,
  terminalAt: nullableTimestampSchema,
});
export type WorkflowRun = z.infer<typeof workflowRunSchema>;

export const workflowOperationKindSchema = z.enum([
  "agent",
  "parallel",
  "pipeline",
  "phase",
  "wait",
]);
export type WorkflowOperationKind = z.infer<typeof workflowOperationKindSchema>;

export const workflowOperationStateSchema = z.enum([
  "queued",
  "dispatched",
  "running",
  "blocked",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
]);
export type WorkflowOperationState = z.infer<typeof workflowOperationStateSchema>;

export const workflowUsageSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
});
export type WorkflowUsage = z.infer<typeof workflowUsageSchema>;

export const workflowOperationSchema = z.strictObject({
  runId: idSchema,
  operationId: idSchema,
  callSiteId: idSchema,
  parentOperationId: idSchema.nullable(),
  phase: z.string().min(1).max(200).nullable(),
  label: z.string().min(1).max(500).nullable(),
  kind: workflowOperationKindSchema,
  input: jsonValueSchema,
  inputSha256: sha256Schema,
  state: workflowOperationStateSchema,
  attempt: z.number().int().nonnegative(),
  requestId: idSchema.nullable(),
  output: jsonValueSchema.nullable(),
  resultArtifact: workflowArtifactReferenceSchema.nullable(),
  error: boundedTextSchema.nullable(),
  usage: workflowUsageSchema.nullable(),
  claimedBy: idSchema.nullable(),
  claimedAt: nullableTimestampSchema,
  createdAt: timestampSchema,
  startedAt: nullableTimestampSchema,
  updatedAt: timestampSchema,
  terminalAt: nullableTimestampSchema,
});
export type WorkflowOperation = z.infer<typeof workflowOperationSchema>;

export const workflowWaitMatchSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("reply"),
    platform: z.literal("discord"),
    channelId: idSchema,
    messageId: idSchema.nullable(),
    fromUserId: idSchema.nullable(),
  }),
  z.strictObject({ kind: z.literal("sleep") }),
]);
export type WorkflowWaitMatch = z.infer<typeof workflowWaitMatchSchema>;

export const workflowWaitStateSchema = z.enum([
  "pending",
  "claimed",
  "resolved",
  "expired",
  "cancelled",
]);
export type WorkflowWaitState = z.infer<typeof workflowWaitStateSchema>;

export const workflowWaitSchema = z.strictObject({
  runId: idSchema,
  operationId: idSchema,
  state: workflowWaitStateSchema,
  match: workflowWaitMatchSchema,
  matchKey: z.string().min(1).max(1_000),
  dueAt: nullableTimestampSchema,
  deadlineAt: nullableTimestampSchema,
  resolverCursor: z.string().max(1_000).nullable(),
  result: jsonValueSchema.nullable(),
  resolvedBy: z.string().max(1_000).nullable(),
  claimedBy: idSchema.nullable(),
  claimedAt: nullableTimestampSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  resolvedAt: nullableTimestampSchema,
});
export type WorkflowWait = z.infer<typeof workflowWaitSchema>;

export const workflowTriggerDefinitionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("immediate") }),
  z.strictObject({ kind: z.literal("timestamp"), at: timestampSchema }),
  z.strictObject({
    kind: z.literal("cron"),
    expression: z.string().min(1).max(500),
    timezone: z.string().min(1).max(200).nullable(),
  }),
  z.strictObject({
    kind: z.literal("reply"),
    platform: platformSchema,
    channelId: idSchema,
    messageId: idSchema.nullable(),
    fromUserId: idSchema.nullable(),
  }),
]);
export type WorkflowTriggerDefinition = z.infer<typeof workflowTriggerDefinitionSchema>;

export const workflowTriggerStateSchema = z.enum(["active", "paused", "completed", "cancelled"]);
export type WorkflowTriggerState = z.infer<typeof workflowTriggerStateSchema>;

export const workflowTriggerSchema = z.strictObject({
  triggerId: idSchema,
  revisionId: idSchema,
  state: workflowTriggerStateSchema,
  definition: workflowTriggerDefinitionSchema,
  args: jsonObjectSchema,
  argsSha256: sha256Schema,
  schedulingPolicy: z.strictObject({
    skipMissed: z.boolean(),
    overlap: z.enum(["coalesce", "parallel"]).default("coalesce"),
  }),
  origin: workflowRunOriginSchema,
  completionTarget: workflowCompletionTargetSchema,
  progressTarget: workflowProgressTargetSchema.nullable(),
  nextFireAt: nullableTimestampSchema,
  lastFireAt: nullableTimestampSchema,
  lastRunId: idSchema.nullable(),
  claimedBy: idSchema.nullable(),
  claimedAt: nullableTimestampSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type WorkflowTrigger = z.infer<typeof workflowTriggerSchema>;

export const workflowProgressPermanentFailureSchema = z.strictObject({
  operation: z.enum(["check-message", "send", "edit"]),
  reason: z.enum([
    "unsupported",
    "invalid-input",
    "platform-mismatch",
    "session-mismatch",
    "not-found",
    "partial-outcome",
    "missing-port",
  ]),
  configurationRevision: z.string().min(1).max(200),
  message: boundedTextSchema,
  failedAt: timestampSchema,
});
export type WorkflowProgressPermanentFailure = z.infer<
  typeof workflowProgressPermanentFailureSchema
>;

export const workflowSurfaceBindingSchema = z.strictObject({
  runId: idSchema,
  target: workflowProgressTargetSchema,
  messageRef: z
    .strictObject({ platform: platformSchema, channelId: idSchema, messageId: idSchema })
    .nullable(),
  lastRenderedSha256: sha256Schema.nullable(),
  lastError: boundedTextSchema.nullable(),
  retryCount: z.number().int().nonnegative(),
  nextAttemptAt: nullableTimestampSchema,
  permanentFailure: workflowProgressPermanentFailureSchema.nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type WorkflowSurfaceBinding = z.infer<typeof workflowSurfaceBindingSchema>;

export const workflowSurfaceActionKindSchema = z.enum(["pause", "resume", "cancel"]);
export type WorkflowSurfaceActionKind = z.infer<typeof workflowSurfaceActionKindSchema>;

export const workflowSurfaceActionSchema = z
  .strictObject({
    actionId: idSchema,
    tokenSha256: sha256Schema,
    runId: idSchema,
    kind: workflowSurfaceActionKindSchema,
    expectedPlatform: platformSchema,
    expectedUserId: idSchema,
    expectedMessageRef: z
      .strictObject({ platform: platformSchema, channelId: idSchema, messageId: idSchema })
      .nullable(),
    expiresAt: timestampSchema,
    consumedAt: nullableTimestampSchema,
    consumedByPlatform: platformSchema.nullable(),
    consumedByUserId: idSchema.nullable(),
    createdAt: timestampSchema,
  })
  .superRefine((action, ctx) => {
    if (
      action.expectedMessageRef &&
      action.expectedMessageRef.platform !== action.expectedPlatform
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["expectedMessageRef", "platform"],
        message: "Workflow action message platform must match its expected platform",
      });
    }
    const consumedIdentityComplete =
      action.consumedByPlatform !== null && action.consumedByUserId !== null;
    if ((action.consumedAt !== null) !== consumedIdentityComplete) {
      ctx.addIssue({
        code: "custom",
        path: ["consumedAt"],
        message: "Workflow action consumption requires a complete actor identity",
      });
    }
    if (
      action.consumedByPlatform !== null &&
      action.consumedByPlatform !== action.expectedPlatform
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["consumedByPlatform"],
        message: "Workflow action consumer platform must match its expected platform",
      });
    }
    if (action.consumedByUserId !== null && action.consumedByUserId !== action.expectedUserId) {
      ctx.addIssue({
        code: "custom",
        path: ["consumedByUserId"],
        message: "Workflow action consumer must match its expected user",
      });
    }
  });
export type WorkflowSurfaceAction = z.infer<typeof workflowSurfaceActionSchema>;

export const workflowSchemaMigrationSchema = z.strictObject({
  version: z.number().int().positive(),
  name: z.string().min(1).max(200),
  appliedAt: timestampSchema,
});
export type WorkflowSchemaMigration = z.infer<typeof workflowSchemaMigrationSchema>;

const RUN_TRANSITIONS = {
  queued: ["running", "paused", "cancelled"],
  running: ["blocked", "paused", "succeeded", "failed", "cancelled"],
  blocked: ["queued", "running", "paused", "failed", "cancelled"],
  paused: ["queued", "running", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
} as const satisfies Record<WorkflowRunState, readonly WorkflowRunState[]>;

const OPERATION_TRANSITIONS = {
  queued: ["dispatched", "cancelled"],
  dispatched: ["running", "queued", "failed", "cancelled", "timed_out"],
  running: ["blocked", "succeeded", "failed", "cancelled", "timed_out"],
  blocked: ["queued", "running", "succeeded", "failed", "cancelled", "timed_out"],
  succeeded: [],
  failed: ["queued"],
  cancelled: [],
  timed_out: ["queued"],
} as const satisfies Record<WorkflowOperationState, readonly WorkflowOperationState[]>;

const WAIT_TRANSITIONS = {
  pending: ["claimed", "resolved", "expired", "cancelled"],
  claimed: ["pending", "resolved", "expired", "cancelled"],
  resolved: [],
  expired: [],
  cancelled: [],
} as const satisfies Record<WorkflowWaitState, readonly WorkflowWaitState[]>;

const TRIGGER_TRANSITIONS = {
  active: ["paused", "completed", "cancelled"],
  paused: ["active", "cancelled"],
  completed: [],
  cancelled: [],
} as const satisfies Record<WorkflowTriggerState, readonly WorkflowTriggerState[]>;

function includesState<TState extends string>(allowed: readonly TState[], next: TState): boolean {
  return allowed.includes(next);
}

export function canTransitionWorkflowRun(from: WorkflowRunState, to: WorkflowRunState): boolean {
  return from === to || includesState(RUN_TRANSITIONS[from], to);
}

export function canTransitionWorkflowOperation(
  from: WorkflowOperationState,
  to: WorkflowOperationState,
): boolean {
  return from === to || includesState(OPERATION_TRANSITIONS[from], to);
}

export function canTransitionWorkflowWait(from: WorkflowWaitState, to: WorkflowWaitState): boolean {
  return from === to || includesState(WAIT_TRANSITIONS[from], to);
}

export function canTransitionWorkflowTrigger(
  from: WorkflowTriggerState,
  to: WorkflowTriggerState,
): boolean {
  return from === to || includesState(TRIGGER_TRANSITIONS[from], to);
}
