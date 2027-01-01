import { z } from "zod";
import {
  actionsPartSchema,
  identitySchema,
  revisionSchema,
  runIdentitySchema,
  workflowCardSchema,
} from "./replay.ts";
import { citationInputFits } from "./assistant-citations.ts";

export const modelReasoningSchema = z.enum([
  "provider-default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type ModelReasoning = z.infer<typeof modelReasoningSchema>;
export const catalogIdentifierSchema = z.string().min(1).max(512);

export const toolModeSchema = z.enum(["restricted", "full"]);
export const participantRoleSchema = z.enum(["read", "edit"]);
export const nativeUserSchema = z.strictObject({
  id: identitySchema,
  displayName: z.string().min(1).max(256),
  avatarUrl: z.string().max(2048).optional(),
  role: z.enum(["owner", "participant", "service"]),
  toolMode: toolModeSchema,
});
export const threadCapabilitiesSchema = z.strictObject({
  read: z.boolean(),
  edit: z.boolean(),
  share: z.boolean(),
});
export const nativeThreadSchema = z.strictObject({
  kind: z.literal("dm").optional(),
  id: identitySchema,
  title: z.string().max(512),
  starterId: identitySchema,
  starterAvatarUrl: z.string().max(2048).optional(),
  starterDisplayName: z.string().max(256).optional(),
  displayStatus: z.enum(["idle", "completed", "working", "error", "input"]).optional(),
  /** "input" needs this viewer's answer; "other" is parked on something else. */
  waitingOn: z.enum(["input", "other"]).optional(),
  hasActiveWorkflow: z.literal(true).optional(),
  hasActiveSchedule: z.literal(true).optional(),
  activeRunId: runIdentitySchema.optional(),
  workingSince: revisionSchema.optional(),
  archived: z.boolean(),
  updatedAt: revisionSchema,
  revision: revisionSchema,
  capabilities: threadCapabilitiesSchema,
  modelId: catalogIdentifierSchema.optional(),
  reasoning: modelReasoningSchema.optional(),
  preview: z
    .strictObject({ role: z.enum(["user", "assistant"]), text: z.string().min(1).max(512) })
    .optional(),
});
export const participantSchema = z.strictObject({
  user: nativeUserSchema,
  role: participantRoleSchema,
});
export const pageInputSchema = z.strictObject({
  cursor: identitySchema.optional(),
  limit: z.number().int().min(1).max(100).default(30),
});
export const threadListSchema = z.strictObject({
  items: z.array(nativeThreadSchema).max(100),
  nextCursor: identitySchema.optional(),
});
export const sidebarSectionSchema = z.enum(["pinned", "active", "settled"]);
export const sidebarPreferencesSchema = z.strictObject({
  autoSettleDays: z.union([z.literal(1), z.literal(3), z.literal(5), z.literal(7), z.literal(30)]),
});
export const sidebarPageSchema = threadListSchema.extend({ total: revisionSchema });
export type SidebarSection = z.infer<typeof sidebarSectionSchema>;
export type SidebarPreferences = z.infer<typeof sidebarPreferencesSchema>;
export const modelChoiceSchema = z.strictObject({
  id: catalogIdentifierSchema,
  label: z.string().min(1).max(256),
  description: z.string().max(1024).optional(),
});
export const catalogModelSchema = modelChoiceSchema.extend({
  provider: z.string(),
  model: z.string(),
  alias: z.string().optional(),
  family: z.string().optional(),
  legacy: z.boolean(),
  reasoning: z.array(modelReasoningSchema),
  defaultReasoning: modelReasoningSchema.optional(),
});
export type CatalogModelChoice = z.infer<typeof catalogModelSchema>;
export const modelCatalogPageSchema = z.strictObject({
  providers: z.array(z.string()),
  models: z.array(catalogModelSchema).max(100),
  nextCursor: z.string().optional(),
});
export const skillChoiceSchema = z.strictObject({
  id: catalogIdentifierSchema,
  name: z.string().min(1).max(256),
  description: z.string().max(1024),
  source: z.string().min(1).max(128),
});
export const commandArgumentSchema = z.strictObject({
  key: z.string().min(1).max(32),
  type: z.enum(["string", "number", "boolean"]),
  description: z.string().max(100).optional(),
  required: z.boolean(),
  choices: z.array(z.string().min(1).max(100)).max(256).optional(),
});
export type CommandArgument = z.infer<typeof commandArgumentSchema>;
export const commandChoiceSchema = z.strictObject({
  id: catalogIdentifierSchema,
  name: z.string().min(1).max(256),
  description: z.string().max(1024),
  kind: z.enum(["builtin", "custom"]),
  argumentHint: z.string().max(256).optional(),
  arguments: z.array(commandArgumentSchema).max(24).optional(),
});
export const agentIdentitySchema = z.strictObject({
  discordUserId: z
    .string()
    .regex(/^[0-9]{1,20}$/)
    .optional(),
  id: z.literal("lilac"),
  displayName: z.string().min(1).max(256),
  avatarUrl: z.string().max(512).optional(),
});
export type AgentIdentity = z.infer<typeof agentIdentitySchema>;

export const displayCatalogSchema = z.strictObject({
  revision: identitySchema,
  agent: agentIdentitySchema.optional(),
  models: z.array(modelChoiceSchema).max(256),
  skills: z.array(skillChoiceSchema).max(512),
  commands: z.array(commandChoiceSchema).max(512),
});
export const catalogReplySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unchanged"), revision: identitySchema }),
  z.strictObject({ kind: z.literal("catalog"), catalog: displayCatalogSchema }),
]);
export const nativeInputSchema = z
  .strictObject({
    threadId: identitySchema,
    commandId: identitySchema,
    historyGeneration: revisionSchema,
    deviceId: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    questionReply: z
      .strictObject({ messageId: identitySchema, token: z.string().min(1).max(128) })
      .optional(),
    text: z.string().max(65_536),
    mode: z.enum(["prompt", "steer", "followup"]),
    attachmentIds: z.array(identitySchema).max(32),
    skillIds: z.array(catalogIdentifierSchema).max(32),
    modelId: catalogIdentifierSchema.optional(),
    reasoning: modelReasoningSchema.optional(),
    command: z
      .strictObject({ id: catalogIdentifierSchema, arguments: z.string().max(65_536) })
      .optional(),
  })
  .refine((input) => citationInputFits(input.text), {
    message: "Quoted input is too long. Shorten the quote or comment.",
  })
  .refine(
    (input) =>
      input.text.trim().length > 0 ||
      input.attachmentIds.length > 0 ||
      input.skillIds.length > 0 ||
      input.command !== undefined,
    {
      message: "Input requires text, an attachment, a skill, or a command",
    },
  )
  .refine(
    (input) =>
      new Set(input.attachmentIds).size === input.attachmentIds.length &&
      new Set(input.skillIds).size === input.skillIds.length,
    {
      message: "Attachment and skill identities must be unique",
    },
  );
export const nativeInputStateSchema = z.enum([
  "uploading",
  "queued",
  "admitted",
  "target-ended",
  "canceled",
  "failed",
]);
export const nativeInputReceiptSchema = z.strictObject({
  commandId: identitySchema.optional(),
  inputId: identitySchema,
  messageId: identitySchema,
  turnId: identitySchema.optional(),
  state: nativeInputStateSchema,
  runId: runIdentitySchema.optional(),
});
export const queuedInputSchema = nativeInputReceiptSchema.extend({
  authorId: identitySchema,
  text: z.string().max(4096),
  mode: z.enum(["prompt", "steer", "followup"]),
  createdAt: revisionSchema,
});
export const uploadStateSchema = z.enum(["pending", "ready", "failed", "canceled"]);
export const resourceDisplaySchema = z.strictObject({
  id: identitySchema,
  name: z.string().min(1).max(512),
  mediaType: z.string().min(1).max(256),
  size: revisionSchema,
  state: uploadStateSchema,
  error: z.string().max(512).optional(),
});
export const configDocumentSchema = z.strictObject({
  kind: z.enum(["core", "mcp"]),
  revision: identitySchema,
  text: z.string().max(1_048_576),
});
export const searchHitSchema = z.strictObject({
  threadId: identitySchema,
  turnId: identitySchema.optional(),
  messageId: identitySchema.optional(),
  position: revisionSchema.optional(),
  title: z.string().max(512),
  excerpt: z.string().max(2048),
  surface: z.enum(["native", "discord", "github"]),
});
export type SearchHit = z.infer<typeof searchHitSchema>;
export const externalThreadSchema = z.strictObject({
  sourceUrl: z.url().max(2048).optional(),
  id: identitySchema,
  title: z.string().max(512),
  surface: z.enum(["discord", "github"]),
  updatedAt: revisionSchema.optional(),
  retrievedAt: revisionSchema,
});
export const nativeDomainErrorSchema = z.strictObject({
  message: z.string().min(1).max(4096),
  field: z.string().max(256).optional(),
  currentRevision: z.union([revisionSchema, identitySchema]).optional(),
});

export type NativeUser = z.infer<typeof nativeUserSchema>;
export type NativeThread = z.infer<typeof nativeThreadSchema>;
export type NativeInput = z.infer<typeof nativeInputSchema>;
export type NativeInputReceipt = z.infer<typeof nativeInputReceiptSchema>;
export type DisplayCatalog = z.infer<typeof displayCatalogSchema>;
export type ResourceDisplay = z.infer<typeof resourceDisplaySchema>;
export type QueuedInput = z.infer<typeof queuedInputSchema>;
export type ModelChoice = z.infer<typeof modelChoiceSchema>;
export type SkillChoice = z.infer<typeof skillChoiceSchema>;
export type Participant = z.infer<typeof participantSchema>;

export const mcpReloadReplySchema = z.strictObject({
  servers: z
    .array(
      z.strictObject({
        name: z.string().max(256),
        state: z.enum([
          "available",
          "unavailable",
          "authentication_required",
          "removed",
          "retained",
          "not_found",
        ]),
        reconciliation: z
          .enum(["new", "changed", "removed", "unchanged", "unavailable", "not_found"])
          .optional(),
        error: z.string().max(4096).optional(),
      }),
    )
    .max(256),
});
export const mcpStatusReplySchema = z.strictObject({
  servers: z
    .array(
      z.strictObject({
        name: z.string().max(256),
        transport: z.enum(["stdio", "http"]),
        state: z.enum(["available", "unavailable", "authentication_required"]),
        toolCount: z.number().int().nonnegative().optional(),
        error: z.string().max(4096).optional(),
      }),
    )
    .max(256),
  oauthCallbackUrl: z.url().max(2048).optional(),
});
export const mcpAuthorizeReplySchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("authorized") }),
  z.strictObject({
    status: z.literal("authorization_required"),
    authorizationUrl: z.url().max(8192),
  }),
]);
export type ConfigDocument = z.infer<typeof configDocumentSchema>;

export const resourcePreviewSchema = z.strictObject({
  text: z.string().max(65_536),
  truncated: z.boolean(),
  byteLength: z.number().int().nonnegative(),
});
export type ResourcePreview = z.infer<typeof resourcePreviewSchema>;

export const subagentSummarySchema = z.strictObject({
  taskTitle: z.string().max(80).optional(),
  model: z.string().max(512).optional(),
  reasoning: modelReasoningSchema.optional(),
  id: runIdentitySchema,
  /** The delegating subagent's `id`; absent when the thread's agent delegated this one. */
  parentId: runIdentitySchema.optional(),
  /** The run this follow-up continues in its child session; absent when this run started it. */
  previousId: runIdentitySchema.optional(),
  /** The first run of this follow-up's child session; absent when this run started the session. */
  firstRunId: runIdentitySchema.optional(),
  activityId: identitySchema,
  turnId: identitySchema,
  profile: z.string().min(1).max(64),
  name: z.string().max(256),
  title: z.string().max(256),
  state: z.enum(["running", "complete", "failed", "canceled"]),
  startedAt: revisionSchema,
});
export type SubagentSummary = z.infer<typeof subagentSummarySchema>;

export const workflowRunSummarySchema = z.strictObject({
  id: runIdentitySchema,
  card: workflowCardSchema,
  thread: z
    .strictObject({
      id: identitySchema,
      title: z.string().max(512),
      /** Absent until the card is posted. */
      source: z
        .strictObject({
          messageId: identitySchema,
          position: revisionSchema,
          actions: actionsPartSchema.optional(),
        })
        .optional(),
    })
    .optional(),
  /** The surface that started a run with no conversation here, such as discord. */
  platform: z.string().min(1).max(32).optional(),
});
export type WorkflowRunSummary = z.infer<typeof workflowRunSummarySchema>;

export const scheduleSummarySchema = z.strictObject({
  id: identitySchema,
  title: z.string().max(256),
  platform: z.enum(["native", "discord", "heartbeat"]),
  /** Absent for the heartbeat, which has no thread to open. */
  thread: z.strictObject({ id: identitySchema, title: z.string().max(512) }).optional(),
  canEdit: z.boolean(),
  state: z.enum(["active", "paused", "ended"]),
  timing: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("cron"), expression: z.string() }),
    z.strictObject({ kind: z.literal("every"), minutes: z.number().int().positive() }),
    z.strictObject({ kind: z.literal("at"), at: revisionSchema }),
  ]),
  timezone: z.string().max(128),
  nextRunAt: revisionSchema.optional(),
  lastRunAt: revisionSchema.optional(),
  /** A run is decided and waits for the conversation to take it. */
  starting: z.literal(true).optional(),
  problem: z.enum(["check", "run"]).optional(),
});
export type ScheduleSummary = z.infer<typeof scheduleSummarySchema>;

/** What a list row does not already show. */
export const scheduleDetailSchema = z.strictObject({
  note: z.string(),
  expiresAt: revisionSchema.optional(),
  check: z
    .strictObject({
      command: z.string(),
      lastAt: revisionSchema.optional(),
      failure: z.string().optional(),
    })
    .optional(),
  runError: z.string().optional(),
});
export type ScheduleDetail = z.infer<typeof scheduleDetailSchema>;

export const workingIndicatorsSchema = z.array(z.string().trim().min(1)).min(1);

export const DEFAULT_DM_CONTEXT_GAP_MS = 7_200_000;
export const DEFAULT_DM_TIMESTAMP_GAP_MS = 1_800_000;
export const nativeTransportSchema = z.enum(["auto", "websocket", "http-sse"]);
export type NativeTransport = z.infer<typeof nativeTransportSchema>;

export const nativeDeploymentSettingsSchema = z.strictObject({
  transport: nativeTransportSchema.default("auto"),
  titleModel: z.string().trim().min(1),
  outputStreaming: z.enum(["paragraph", "complete"]),
  dmContextGapMs: z.number().int().positive().default(DEFAULT_DM_CONTEXT_GAP_MS),
  dmTimestampGapMs: z.number().int().positive().default(DEFAULT_DM_TIMESTAMP_GAP_MS),
  oldMessageSelectionMaxAgeMs: z.number().int().positive().nullable(),
  storageRetentionMaxAgeMs: z.number().int().positive().nullable(),
  crossThreadSend: z.strictObject({ triggerRun: z.boolean() }),
});
export type NativeDeploymentSettings = z.infer<typeof nativeDeploymentSettingsSchema>;
export const nativeDeploymentDocumentSchema = z.strictObject({
  settings: nativeDeploymentSettingsSchema,
  revision: z.number().int().nonnegative(),
});
