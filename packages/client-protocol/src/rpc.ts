import { modelReasoningSchema, modelCatalogPageSchema } from "./domain";
import { themeCatalogSchema } from "./appearance.ts";
import { voiceCleanupInputSchema, voiceCleanupReplySchema, voiceStatusSchema } from "./voice.ts";
import { nativeQuestionSchema } from "./questions.ts";
import { secretRequestAnswerSchema } from "./secret-requests.ts";
import { conversationReferenceSchema, REFERENCE_SNIPPET_LENGTH } from "./references.ts";
import {
  outlinePreviewInputSchema,
  outlinePreviewsSchema,
  threadOutlineInputSchema,
  threadOutlineSchema,
} from "./outline.ts";
import type { InferContractRouterInputs, InferContractRouterOutputs } from "@orpc/contract";
import { eventIterator, oc } from "@orpc/contract";
import { z } from "zod";
import {
  hydrationSchema,
  identitySchema,
  liveUpdateSchema,
  referenceTurnSchema,
  replayCheckpointSchema,
  replayReplySchema,
  revisionSchema,
  runIdentitySchema,
  displayMessageSchema,
  displayPartSchema,
  MAX_REPLAY_BATCH_BYTES,
  MAX_REPLAY_TEXT_LENGTH,
} from "./replay.ts";
import {
  nativeDeploymentSettingsSchema,
  nativeTransportSchema,
  nativeDeploymentDocumentSchema,
  subagentSummarySchema,
  workflowRunSummarySchema,
  scheduleDetailSchema,
  scheduleSummarySchema,
  catalogReplySchema,
  agentIdentitySchema,
  catalogIdentifierSchema,
  configDocumentSchema,
  externalThreadSchema,
  nativeDomainErrorSchema,
  nativeInputReceiptSchema,
  nativeInputSchema,
  nativeThreadSchema,
  nativeUserSchema,
  pageInputSchema,
  participantRoleSchema,
  participantSchema,
  queuedInputSchema,
  resourceDisplaySchema,
  searchHitSchema,
  threadListSchema,
  toolModeSchema,
  mcpReloadReplySchema,
  mcpStatusReplySchema,
  mcpAuthorizeReplySchema,
  sidebarSectionSchema,
  sidebarPreferencesSchema,
  sidebarPageSchema,
  workingIndicatorsSchema,
} from "./domain.ts";

export const nativeErrorMap = {
  AUTH_REFRESH_REQUIRED: { status: 401, data: nativeDomainErrorSchema },
  UNAUTHENTICATED: { status: 401, data: nativeDomainErrorSchema },
  FORBIDDEN: { status: 403, data: nativeDomainErrorSchema },
  NOT_FOUND: { status: 404, data: nativeDomainErrorSchema },
  CONFLICT: { status: 409, data: nativeDomainErrorSchema },
  INVALID_INPUT: { status: 422, data: nativeDomainErrorSchema },
  NOT_READY: { status: 503, data: nativeDomainErrorSchema },
};
const procedure = oc.errors(nativeErrorMap);
const threadIdInput = z.strictObject({ threadId: identitySchema });
const scheduleIdInput = z.strictObject({ scheduleId: identitySchema });
/** Without a thread, file calls use the caller's own file access. */
const fileAccessInput = threadIdInput.partial();
const mutationInput = threadIdInput.extend({
  commandId: identitySchema,
  historyGeneration: revisionSchema,
});
const successSchema = z.strictObject({ ok: z.literal(true) });
export const threadSyncInputSchema = threadIdInput.extend({
  checkpoint: replayCheckpointSchema.optional(),
});

export const displayStreamTargetSchema = z.discriminatedUnion("kind", [
  threadIdInput.extend({ kind: z.literal("thread") }),
  threadIdInput.extend({ kind: z.literal("subagent"), agentId: runIdentitySchema }),
]);
export type DisplayStreamTarget = z.infer<typeof displayStreamTargetSchema>;
const displayStreamInputSchema = z.strictObject({ target: displayStreamTargetSchema });
const displayStreamSyncSchema = displayStreamInputSchema.extend({
  checkpoint: replayCheckpointSchema.optional(),
});

export const threadEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("replay"), reply: replayReplySchema }),
  z.strictObject({ kind: z.literal("update"), update: liveUpdateSchema }),
  z.strictObject({ kind: z.literal("hydration"), hydration: hydrationSchema }),
  z.strictObject({ kind: z.literal("thread"), thread: nativeThreadSchema }),
  z.strictObject({ kind: z.literal("input"), receipt: nativeInputReceiptSchema }),
  z.strictObject({ kind: z.literal("revoked") }),
  z.strictObject({ kind: z.literal("deleted") }),
]);
export const bootstrapInputSchema = z.strictObject({
  threadId: identitySchema.optional(),
  checkpoint: replayCheckpointSchema.optional(),
  catalogRevision: identitySchema.optional(),
});
/** What Core answers over HTTP to a request without a session. A proxy answers something else. */
export const SESSION_REQUIRED_ERROR = "Authentication required";
export const bootstrapReplySchema = z.strictObject({
  installationId: identitySchema,
  transport: nativeTransportSchema.optional(),
  viewer: nativeUserSchema,
  threads: threadListSchema,
  catalog: catalogReplySchema,
  selectedThread: replayReplySchema.optional(),
  selectedThreadUnavailable: z.literal(true).optional(),
  catalogCursor: identitySchema,
  workingIndicators: workingIndicatorsSchema.optional(),
});
export const catalogEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("thread"), thread: nativeThreadSchema, cursor: identitySchema }),
  z.strictObject({ kind: z.literal("removed"), threadId: identitySchema, cursor: identitySchema }),
  z.strictObject({
    kind: z.literal("catalog-invalidated"),
    revision: identitySchema,
    cursor: identitySchema,
  }),
  z.strictObject({ kind: z.literal("resync"), cursor: identitySchema }),
]);
export const hydrationInputSchema = threadIdInput.extend({
  historyGeneration: revisionSchema,
  projectionRevision: revisionSchema,
  slotId: identitySchema,
  /** Load the turns around this position inside the deferred range instead of its newest turns. */
  aroundPosition: revisionSchema.optional(),
});
export const turnPageChunkSchema = z.strictObject({
  messageId: identitySchema,
  partIndex: revisionSchema,
  part: displayPartSchema,
  fragment: z
    .strictObject({ offset: revisionSchema, total: revisionSchema, json: z.string().max(16_384) })
    .optional(),
});
export const turnPageSchema = z
  .strictObject({
    turnId: identitySchema,
    historyGeneration: revisionSchema,
    projectionRevision: revisionSchema,
    messages: z.array(displayMessageSchema).max(128),
    chunks: z.array(turnPageChunkSchema).max(128).optional(),
    nextCursor: identitySchema.optional(),
  })
  .refine(
    (page) => new TextEncoder().encode(JSON.stringify(page)).byteLength <= MAX_REPLAY_BATCH_BYTES,
    {
      message: "Turn page exceeds the batch byte budget",
    },
  );
export const activityTextSchema = z.strictObject({
  detail: z.string().max(MAX_REPLAY_TEXT_LENGTH).optional(),
  output: z.string().max(MAX_REPLAY_TEXT_LENGTH).optional(),
});
export const pushSubscriptionSchema = z.strictObject({
  endpoint: z.url().max(2048),
  keys: z.strictObject({
    p256dh: z.string().regex(/^[A-Za-z0-9_-]{87}$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  }),
  completion: z.boolean(),
  failure: z.boolean(),
});
export const notificationContentSchema = z.strictObject({
  threadId: identitySchema,
  title: z.string().max(600),
  body: z.string().max(240),
  tag: z.string().max(1024),
});
export const nativeContract = {
  questions: {
    read: procedure
      .input(threadIdInput.extend({ messageId: identitySchema }))
      .output(nativeQuestionSchema),
    pending: procedure.input(threadIdInput).output(z.array(nativeQuestionSchema)),
    dismiss: procedure
      .input(
        threadIdInput.extend({
          messageId: identitySchema,
          historyGeneration: revisionSchema,
          token: z.string().min(1).max(128),
        }),
      )
      .output(successSchema),
  },
  secrets: {
    answer: procedure
      .input(threadIdInput.extend({ messageId: identitySchema, answer: secretRequestAnswerSchema }))
      .output(successSchema),
  },
  notifications: {
    presence: procedure
      .input(
        z.strictObject({
          threadId: identitySchema.optional(),
          clientId: identitySchema,
        }),
      )
      .output(successSchema),
    key: procedure.input(z.strictObject({})).output(z.strictObject({ publicKey: z.string() })),
    subscribe: procedure.input(pushSubscriptionSchema).output(successSchema),
    unsubscribe: procedure
      .input(z.strictObject({ endpoint: z.string().max(2048) }))
      .output(successSchema),
    read: procedure.input(threadIdInput).output(notificationContentSchema),
  },
  streams: {
    sync: procedure.input(displayStreamSyncSchema).output(replayReplySchema),
    watch: procedure.input(displayStreamSyncSchema).output(eventIterator(threadEventSchema)),
    hydrate: procedure
      .input(
        displayStreamInputSchema.extend({
          slotId: identitySchema,
          historyGeneration: revisionSchema,
          projectionRevision: revisionSchema,
          aroundPosition: revisionSchema.optional(),
        }),
      )
      .output(hydrationSchema),
    turnPage: procedure
      .input(
        displayStreamInputSchema.extend({
          turnId: identitySchema,
          historyGeneration: revisionSchema,
          projectionRevision: revisionSchema,
          cursor: identitySchema,
        }),
      )
      .output(turnPageSchema),
    activity: procedure
      .input(displayStreamInputSchema.extend({ turnId: identitySchema, partId: identitySchema }))
      .output(activityTextSchema),
  },
  computer: {
    read: procedure.input(threadIdInput).output(
      z.strictObject({
        desktop: z
          .strictObject({
            generation: z.string().min(1).max(128),
            url: z.union([z.url().max(8192), z.string().startsWith("/computer.html?").max(8192)]),
            password: z.string().min(1).max(256),
            expiresAt: z.string().max(64),
          })
          .nullable(),
      }),
    ),
  },
  links: {
    preview: procedure.input(z.strictObject({ url: z.string().min(1).max(8192) })).output(
      z.strictObject({
        title: z.string().max(512).optional(),
        description: z.string().max(2048).optional(),
        image: z.string().max(8192).optional(),
        icon: z.string().max(8192).optional(),
      }),
    ),
  },
  sidebar: {
    preferences: procedure.input(z.strictObject({})).output(sidebarPreferencesSchema),
    configure: procedure.input(sidebarPreferencesSchema).output(sidebarPreferencesSchema),
    list: procedure
      .input(
        pageInputSchema.extend({
          section: sidebarSectionSchema,
          limit: z.number().int().min(0).max(100).default(30),
        }),
      )
      .output(sidebarPageSchema),
    move: procedure
      .input(
        threadIdInput.extend({
          section: sidebarSectionSchema,
          atStart: z.boolean().optional(),
          beforeId: identitySchema.optional(),
          afterId: identitySchema.optional(),
        }),
      )
      .output(successSchema),
  },
  connection: {
    reauthenticate: procedure
      .input(z.strictObject({ token: z.string().min(1).max(16_384) }))
      .output(nativeUserSchema),
    logout: procedure.input(z.strictObject({})).output(successSchema),
  },
  bootstrap: {
    get: procedure.input(bootstrapInputSchema).output(bootstrapReplySchema),
    watch: procedure
      .input(z.strictObject({ cursor: identitySchema }))
      .output(eventIterator(catalogEventSchema)),
  },
  threads: {
    context: procedure.input(threadIdInput).output(
      z.strictObject({
        historyGeneration: revisionSchema,
        evaluatedAt: revisionSchema,
        firstTurnPosition: revisionSchema.nullable(),
        hasSummary: z.boolean(),
        summarizedBeforePosition: revisionSchema.optional(),
        active: z.boolean(),
        expiresAt: revisionSchema.optional(),
        timestampGapMs: z.number().int().positive(),
      }),
    ),
    outline: procedure.input(threadOutlineInputSchema).output(threadOutlineSchema),
    outlinePreviews: procedure.input(outlinePreviewInputSchema).output(outlinePreviewsSchema),
    get: procedure.input(threadIdInput).output(nativeThreadSchema),
    list: procedure
      .input(
        pageInputSchema.extend({
          archived: z.boolean().optional(),
          excludeSettled: z.boolean().optional(),
          query: z.string().max(256).optional(),
        }),
      )
      .output(threadListSchema),
    create: procedure
      .input(
        z.strictObject({
          commandId: identitySchema,
          title: z.string().max(512),
          autoTitle: z.boolean().optional(),
          modelId: catalogIdentifierSchema.optional(),
          reasoning: modelReasoningSchema.optional(),
        }),
      )
      .output(nativeThreadSchema),
    update: procedure
      .input(
        threadIdInput.extend({
          expectedRevision: revisionSchema,
          title: z.string().max(512).optional(),
          archived: z.boolean().optional(),
          regenerateTitle: z.literal(true).optional(),
          modelId: catalogIdentifierSchema.optional(),
          reasoning: modelReasoningSchema.optional(),
        }),
      )
      .output(nativeThreadSchema),
    delete: procedure.input(mutationInput).output(successSchema),
    markRead: procedure
      .input(threadIdInput.extend({ turnId: identitySchema }))
      .output(successSchema),
    sync: procedure.input(threadSyncInputSchema).output(replayReplySchema),
    watch: procedure.input(threadSyncInputSchema).output(eventIterator(threadEventSchema)),
    hydrate: procedure.input(hydrationInputSchema).output(hydrationSchema),
    turnPage: procedure
      .input(
        threadIdInput.extend({
          turnId: identitySchema,
          historyGeneration: revisionSchema,
          projectionRevision: revisionSchema,
          cursor: identitySchema,
        }),
      )
      .output(turnPageSchema),
    rewind: procedure
      .input(mutationInput.extend({ turnId: identitySchema, expectedRevision: revisionSchema }))
      .output(z.strictObject({ text: z.string().max(65_536), checkpoint: replayCheckpointSchema })),
  },
  actions: {
    invoke: procedure
      .input(
        threadIdInput.extend({
          messageId: identitySchema,
          actionId: z.string().min(1).max(512),
          requestId: z.string().min(1).max(512),
          revision: revisionSchema,
          commandId: identitySchema,
        }),
      )
      .output(z.strictObject({ outcome: z.enum(["accepted", "already-applied", "stale"]) })),
  },
  reactions: {
    set: procedure
      .input(
        threadIdInput.extend({
          messageId: identitySchema,
          emoji: z.string().min(1).max(128),
          active: z.boolean(),
        }),
      )
      .output(successSchema),
  },
  participants: {
    list: procedure
      .input(threadIdInput)
      .output(z.strictObject({ items: z.array(participantSchema).max(256) })),
    set: procedure
      .input(threadIdInput.extend({ userId: identitySchema, role: participantRoleSchema }))
      .output(successSchema),
    remove: procedure.input(threadIdInput.extend({ userId: identitySchema })).output(successSchema),
  },
  profile: {
    get: procedure.input(z.strictObject({})).output(nativeUserSchema),
    update: procedure
      .input(z.strictObject({ displayName: z.string().trim().min(1).max(256) }))
      .output(nativeUserSchema),
  },
  identity: {
    update: procedure
      .input(
        z.strictObject({
          displayName: z.string().trim().min(1).max(256),
          discordUserId: z
            .string()
            .regex(/^[0-9]{1,20}$/)
            .nullable()
            .optional(),
        }),
      )
      .output(agentIdentitySchema),
  },
  users: {
    list: procedure.input(pageInputSchema).output(
      z.strictObject({
        items: z.array(nativeUserSchema).max(100),
        nextCursor: identitySchema.optional(),
      }),
    ),
    add: procedure
      .input(
        z.strictObject({ providerUserId: z.string().min(1).max(256), toolMode: toolModeSchema }),
      )
      .output(nativeUserSchema),
    setToolMode: procedure
      .input(z.strictObject({ userId: identitySchema, toolMode: toolModeSchema }))
      .output(nativeUserSchema),
  },
  inputs: {
    submit: procedure.input(nativeInputSchema).output(nativeInputReceiptSchema),
  },
  runs: {
    cancel: procedure
      .input(mutationInput.extend({ runId: runIdentitySchema.optional() }))
      .output(successSchema),
    queue: procedure
      .input(threadIdInput)
      .output(z.strictObject({ items: z.array(queuedInputSchema).max(128) })),
    removeQueued: procedure
      .input(mutationInput.extend({ inputId: identitySchema }))
      .output(successSchema),
  },
  appearance: {
    themes: procedure.input(z.strictObject({})).output(themeCatalogSchema),
  },
  voice: {
    status: procedure.input(z.strictObject({})).output(voiceStatusSchema),
    cleanup: procedure.input(voiceCleanupInputSchema).output(voiceCleanupReplySchema),
  },
  catalogs: {
    models: procedure
      .input(
        z.strictObject({
          provider: z.string().optional(),
          search: z.string().max(256).optional(),
          cursor: z.string().optional(),
          ids: z.array(catalogIdentifierSchema).max(100).optional(),
        }),
      )
      .output(modelCatalogPageSchema),
    favorites: procedure
      .input(z.strictObject({}))
      .output(z.array(catalogIdentifierSchema).max(100)),
    favorite: procedure
      .input(z.strictObject({ modelId: catalogIdentifierSchema, favorite: z.boolean() }))
      .output(z.array(catalogIdentifierSchema).max(100)),
    get: procedure
      .input(z.strictObject({ revision: identitySchema.optional() }))
      .output(catalogReplySchema),
  },
  files: {
    tree: procedure.input(fileAccessInput).output(
      z.strictObject({
        root: z.string(),
        paths: z.array(z.string()),
        truncated: z.boolean(),
      }),
    ),
    document: procedure.input(fileAccessInput.extend({ path: z.string().min(1).max(4096) })).output(
      z.strictObject({
        path: z.string(),
        text: z.string(),
        revision: z.string(),
      }),
    ),
    save: procedure
      .input(
        fileAccessInput.extend({
          path: z.string().min(1).max(4096),
          text: z.string().max(2_097_152),
          expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
        }),
      )
      .output(z.strictObject({ path: z.string(), text: z.string(), revision: z.string() })),
    resolve: procedure.input(fileAccessInput.extend({ path: z.string().min(1).max(4096) })).output(
      z.strictObject({
        path: z.string(),
        name: z.string(),
        mediaType: z.string(),
        href: z.string(),
      }),
    ),
  },
  resources: {
    reserve: procedure
      .input(
        threadIdInput.extend({
          commandId: identitySchema,
          name: z.string().min(1).max(512),
          mediaType: z.string().min(1).max(256),
          size: revisionSchema,
        }),
      )
      .output(resourceDisplaySchema),
    get: procedure
      .input(z.strictObject({ resourceId: identitySchema }))
      .output(resourceDisplaySchema),
  },
  config: {
    readDeployment: procedure.input(z.strictObject({})).output(nativeDeploymentDocumentSchema),
    setDeployment: procedure
      .input(
        z.strictObject({
          settings: nativeDeploymentSettingsSchema,
          expectedRevision: revisionSchema,
        }),
      )
      .output(nativeDeploymentDocumentSchema),
    read: procedure
      .input(z.strictObject({ kind: z.enum(["core", "mcp"]) }))
      .output(configDocumentSchema),
    save: procedure
      .input(
        z.strictObject({
          kind: z.enum(["core", "mcp"]),
          expectedRevision: identitySchema,
          text: z.string().max(1_048_576),
        }),
      )
      .output(configDocumentSchema),
    reloadMcp: procedure.input(z.strictObject({})).output(mcpReloadReplySchema),
    mcpStatus: procedure.input(z.strictObject({})).output(mcpStatusReplySchema),
    authorizeMcp: procedure
      .input(z.strictObject({ serverId: z.string().min(1).max(256) }))
      .output(mcpAuthorizeReplySchema),
  },
  references: {
    range: procedure.input(conversationReferenceSchema).output(conversationReferenceSchema),
    resolve: procedure.input(conversationReferenceSchema).output(
      z.strictObject({
        title: z.string().max(512),
        conversationThreadId: z.string().max(512).optional(),
        snippet: z.string().max(REFERENCE_SNIPPET_LENGTH).optional(),
        sourceUrl: z.url().optional(),
      }),
    ),
    read: procedure
      .input(
        z.strictObject({
          target: conversationReferenceSchema,
          cursor: identitySchema.optional(),
          direction: z.enum(["before", "after"]).optional(),
        }),
      )
      .output(
        z.strictObject({
          title: z.string().max(512),
          messages: z.array(displayMessageSchema).max(128),
          /** Matched to messages by message position. */
          turns: z.array(referenceTurnSchema).max(128).optional(),
          nextCursor: identitySchema.optional(),
          messageFound: z.boolean(),
          checkpoint: replayCheckpointSchema.optional(),
          anchorMessageId: identitySchema.optional(),
          nextAfter: identitySchema.optional(),
          sourceUrl: z.url().optional(),
        }),
      ),
  },
  search: {
    query: procedure
      .input(
        pageInputSchema.extend({
          query: z.string().min(1).max(1024),
          threadId: identitySchema.optional(),
        }),
      )
      .output(
        z.strictObject({
          items: z.array(searchHitSchema).max(100),
          nextCursor: identitySchema.optional(),
        }),
      ),
  },
  subagents: {
    list: procedure.input(threadIdInput.extend({ cursor: identitySchema.optional() })).output(
      z.strictObject({
        items: z.array(subagentSummarySchema).max(100),
        nextCursor: identitySchema.optional(),
      }),
    ),
    read: procedure
      .input(
        threadIdInput.extend({
          agentId: runIdentitySchema,
          before: z.number().int().nonnegative().optional(),
          from: z.number().int().nonnegative().optional(),
        }),
      )
      .output(
        z.strictObject({
          agent: subagentSummarySchema,
          messages: z.array(displayMessageSchema).max(40),
          nextBefore: z.number().int().nonnegative().optional(),
          unavailable: z.boolean(),
          offset: z.number().int().nonnegative(),
          total: z.number().int().nonnegative(),
        }),
      ),
  },
  workflows: {
    list: procedure
      .input(
        pageInputSchema.extend({
          state: z.enum(["active", "finished", "failed", "done"]),
          query: z.string().min(1).max(256).optional(),
        }),
      )
      .output(
        z.strictObject({
          items: z.array(workflowRunSummarySchema).max(100),
          nextCursor: identitySchema.optional(),
        }),
      ),
    get: procedure
      .input(
        z.strictObject({
          runId: runIdentitySchema,
          /** Leaves out result and failure text. */
          preview: z.boolean().optional(),
        }),
      )
      .output(workflowRunSummarySchema),
  },
  schedules: {
    list: procedure
      .input(z.strictObject({}))
      .output(z.strictObject({ items: z.array(scheduleSummarySchema) })),
    get: procedure.input(scheduleIdInput).output(scheduleDetailSchema),
    update: procedure.input(scheduleIdInput.extend({ enabled: z.boolean() })).output(successSchema),
    run: procedure.input(scheduleIdInput).output(successSchema),
    delete: procedure.input(scheduleIdInput).output(successSchema),
  },
  external: {
    list: procedure.input(pageInputSchema).output(
      z.strictObject({
        items: z.array(externalThreadSchema).max(100),
        nextCursor: identitySchema.optional(),
      }),
    ),
    read: procedure
      .input(z.strictObject({ threadId: identitySchema, cursor: identitySchema.optional() }))
      .output(
        z.strictObject({
          thread: externalThreadSchema,
          messages: z.array(displayMessageSchema).max(128),
          nextCursor: identitySchema.optional(),
        }),
      ),
  },
};

export type NativeContract = typeof nativeContract;
export type ThreadEvent = z.infer<typeof threadEventSchema>;
export type BootstrapReply = z.infer<typeof bootstrapReplySchema>;
export type BootstrapInput = z.infer<typeof bootstrapInputSchema>;
export type CatalogEvent = z.infer<typeof catalogEventSchema>;
export type TurnPage = z.infer<typeof turnPageSchema>;
export type ActivityText = z.infer<typeof activityTextSchema>;
export type NativeErrorCode = keyof typeof nativeErrorMap;

export type NativeRpcInputs = InferContractRouterInputs<typeof nativeContract>;
export type NativeRpcOutputs = InferContractRouterOutputs<typeof nativeContract>;
