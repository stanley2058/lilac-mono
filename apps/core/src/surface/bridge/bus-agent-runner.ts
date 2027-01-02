import {
  expiredWakeOutcome,
  hasWakeDeadline,
  hasWakeOutput,
  isScheduledControl,
  skipScheduledWake,
} from "./bus-agent-runner/scheduled-wake";
import {
  EXPIRED_INPUT_TEXT,
  INTERRUPTED_TURN_TEXT,
  interactiveExpired,
  originalInputTime,
  interruption,
  recordFailedRecovery,
  runDisruptions,
  type DisruptionStore,
} from "./bus-agent-runner/downtime";
import {
  discordInputKeys,
  withoutDiscordInput,
  discordInputMessageIds,
  joinPromptMessageIds,
} from "@stanley2058/lilac-surface-discord/discord-input";
import { recoverAnthropicThinking } from "../../agent/anthropic-thinking-recovery";
import { createModelMediaFilter } from "../../agent/model-media-filter";
import { findCatalogModel } from "@stanley2058/lilac-utils";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import { planJobEventBoundary } from "@stanley2058/lilac-execution/jobs/job-events";
import type { JobService } from "@stanley2058/lilac-execution/jobs/job-service";
import type {
  AnswerRun,
  NewAnswerRun,
  SqliteAnswerStore,
} from "@stanley2058/lilac-request-delivery/answer-store";
import type { QuestionService } from "@stanley2058/lilac-request-delivery/question-service";
import { QuestionContinuation } from "@stanley2058/lilac-request-delivery/question-continuation";
import type { QuestionCall } from "@stanley2058/lilac-surface-contracts/question-domain";
import { answerValueOr } from "./relay-answer";
import { createRunSpeedTracker } from "./bus-agent-runner/run-speed";
import { createRunWaitTracker } from "./bus-agent-runner/run-wait";
import {
  buildGeneratedMessage,
  generatedMessageMetadata,
  RunSuspended,
} from "@stanley2058/lilac-agent";
import { customCommandUserContent } from "./bus-agent-runner/generated-command-content";
import { expandConversationReferencesForModel } from "./conversation-references";
import { OUTPUT_STREAM_TTL_SECONDS, type NativeOutputFrontier } from "@stanley2058/lilac-event-bus";
import type { McpImageCheckpointReference } from "@stanley2058/lilac-utils/mcp-image-checkpoint";
import {
  McpImageCheckpointRegistry,
  materializeMcpImageCheckpoint,
} from "@stanley2058/lilac-request-delivery/image-checkpoint";
import {
  createCoreAgentComposition,
  resolveModelViewMediaTarget,
  resolveStoredResourceProviderTarget,
  selectNextNativeModelFallback,
  prepareCoreProviderBinding,
  supportsCoreModelFallback,
} from "../../agent/agent-composition";
import { createCoreClaudeComposition } from "../../agent/claude-composition";

import { captureError } from "@stanley2058/lilac-utils/error-capture";
import {
  RetryBudget,
  retryTemporary,
  type RetryClock,
} from "@stanley2058/lilac-utils/retry-temporary";
import { consumerId } from "@stanley2058/lilac-event-bus/event-bus-consumer";

import {
  type CallWarning,
  type FinishReason,
  type LanguageModelUsage,
  type ModelMessage,
  type ToolSet,
} from "ai";
import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";
import type {
  ConfiguredModelChainEntry,
  CoreConfig,
  JSONObject,
  CustomCommandResult,
  DurableResolvedModelRequest,
  ModelCapabilityInfo,
  ModelResolutionFailed,
  ModelReasoningEffort,
  ResolvedModelPlan,
  ResolvedModelRef,
} from "@stanley2058/lilac-utils";
import {
  AgentProviderOptionsInvalid,
  captureTelemetryAgentRun,
  captureTelemetryError,
  CUSTOM_COMMAND_TOOL_NAME,
  isTelemetryUsageCaptureActive,
  deriveSubagentIdleTimeoutMs,
  parseAgentProviderOptions,
  env,
  formatTaggedErrorForLog,
  getCoreConfig,
  isRecord,
  ModelCapability,
  openAIMessagePhase,
  createLogger,
  resolveEditingToolMode,
  fromDurableResolvedModelPlanResult,
  openAICompatibleServersOf,
  resolveModelChainResult,
  resolveModelPlanResult,
  resolveRouterSessionConfig,
  resolveSubagentPermissionProfile,
  resolveSubagentPermissionProfileName,
  withModelPlanReasoning,
} from "@stanley2058/lilac-utils";
import {
  EVENT_DEAD_LETTER_MAX_ATTEMPTS,
  EventDeliveryStopped,
  lilacEventTypes,
  type AdapterPlatform,
  type DecodedLilacMessageForTopic,
  type LilacBus,
  type RequestLifecycleState,
  type StoredMessageV1,
} from "@stanley2058/lilac-event-bus";
import {
  advanceHistoryProviderState,
  AiSdkPiAgent,
  attachAutoCompaction,
  isLikelyContextOverflowError,
  NewestMessageTooLarge,
  buildSafeRecoveryCheckpoint,
  buildSyntheticToolCallId,
  classifyHistoryProviderFamily,
  createAgentRunIdleWatchdog,
  createRetryBackoffBudget,
  sumLanguageModelUsage,
  type AiSdkPiAgentOptions,
  type AiSdkPiAgentEvent,
  type AgentInputQueueId,
  type HistoryProviderState,
  type RetryBackoffAborted,
  type RetryBackoffAttempt,
  type RetryBackoffDelayFailed,
  type TransformMessagesContext,
  type PrepareFullModelView,
  isCompactionSummaryMessage,
} from "@stanley2058/lilac-agent";

import fs from "node:fs/promises";

import path from "node:path";

import type { BuiltLevel1Toolset, CoreToolPluginManager } from "../../plugins";
import type {
  ToolResultArtifactSteps,
  ToolResultArtifactStore,
} from "@stanley2058/lilac-tool-results/core-artifact-store";
import { createAgentOutputActivityPublisher } from "../../shared/agent-output-activity";
import {
  createToolResultOutputNormalizer,
  normalizeSubagentFinalText,
} from "@stanley2058/lilac-tool-results/core-output-normalizer";
import type {
  SubagentDelegationRegistration,
  TrustedSubagentDelegationRegistration,
} from "@stanley2058/lilac-workflow/subagent-delegation";
import type {
  WorkflowLiveParentBridge,
  WorkflowLiveParentCompletion,
  WorkflowLiveParentCompletionIdentity,
} from "@stanley2058/lilac-workflow/workflow-live-parent-bridge";
import type { WorkflowSubagentDispatcher } from "@stanley2058/lilac-workflow/workflow-subagent-dispatcher";
import {
  DurableWorkflowSqliteDriverFailure,
  type DurableWorkflowStore,
  type WorkflowRequestTerminalReceipt,
} from "@stanley2058/lilac-workflow/durable-workflow-store";
import type { WorkflowUsage } from "@stanley2058/lilac-workflow/workflow-domain";
import type { WorkflowRequestPolicy } from "@stanley2058/lilac-workflow/workflow-request-authority";
import {
  createRequestMessageCache,
  type RequestIdentityAliasTargetOccupied,
  type RequestIdentitySourceMissing,
  type RequestMessageCache,
  type RequestMessageCacheOwner,
} from "../../tool-server/request-message-cache";
import { formatDiscordMessageRequestId } from "@stanley2058/lilac-surface-contracts/request-ids";
import {
  parseNativeRequestMetadata,
  AuthenticatedRequestProjectionInvalid,
  isAuthenticatedRequestProjectionSemanticallyValid,
  isPersistedRecoveryAuthenticatedRequestProjectionSemanticallyValid,
  projectAuthenticatedRequest,
  type AuthenticatedRequestProjection,
} from "@stanley2058/lilac-surface-contracts/authenticated-request";
import { getBuiltinSurfaceProtocol } from "@stanley2058/lilac-surface-contracts/builtin-surface-protocols";
import { formatToolArgsForDisplayWithSpecs } from "@stanley2058/lilac-execution/tool-args-display";
import {
  isHeartbeatAckText,
  isHeartbeatSessionId,
} from "@stanley2058/lilac-surface-contracts/heartbeat-session";

import {
  buildHeartbeatHandoffTranscript,
  heartbeatDeferredHandoffRequestId,
  extractHeartbeatSurfaceSendHandoffs,
  HEARTBEAT_HANDOFF_SESSION_ID,
  type HeartbeatSendHandoff,
} from "@stanley2058/lilac-transcript/heartbeat-handoff";
import { isHeartbeatHistory } from "../../heartbeat/heartbeat-history";
import {
  COMPACTION_CHECKPOINT_FORMAT_VERSION,
  TranscriptStoreSqliteDriverFailure,
  type TranscriptSnapshot,
  type TranscriptStoreReadError,
  type TranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";
import { type ConversationThreadToolService } from "@stanley2058/lilac-conversation-memory/thread-service";
import {
  createStoredMessageIdentityProjectionV1,
  isTemporaryMaterializationFailure,
  materializeStoredMessagesV1,
  projectStoredMessagesV1,
  StoredMessageProjectionError,
  type StoredMessageIdentityProjectionV1,
} from "@stanley2058/lilac-transcript/stored-message-materialization";
import type { ResourceAccess } from "@stanley2058/lilac-transcript/resource";
import { defaultStoredBlobFilename } from "@stanley2058/lilac-transcript/transcript-persistence-codec";
import type {
  CoreAcceptedRequestWork,
  CorePreparedRequestEnvelope,
  CoreRequestOutputMetadata,
  DamagedRequestDelivery,
  RequestDeliveryCoordinator,
  RequestDeliveryTerminalOutcome,
} from "@stanley2058/lilac-request-delivery";
import type {
  AcceptedRequestDelivery,
  PreparedRequestDelivery,
} from "@stanley2058/lilac-request-delivery/types";
import {
  type AgentRunJournal,
  type AgentRunRecoveryHead,
} from "@stanley2058/lilac-request-delivery/agent-run-journal";
import {
  acceptedSkipReplyOutput,
  completedSkipReply,
  latestDiscordInput,
  saveDiscordSkip,
  decodeSkipReplyReason,
  discordResponseStart,
} from "@stanley2058/lilac-surface-discord/skip-reply";
import type {
  DiscordMissedInputOutcome,
  DiscordRequestRouter,
} from "@stanley2058/lilac-surface-discord/discord-request-router";
import {
  isPossibleNoReplyPrefix,
  resolveReplyDeliveryFromFinalText,
} from "@stanley2058/lilac-surface-contracts/reply-directive";
import {
  formatBridgeLogContext,
  formatBridgeTaggedErrorForLog,
} from "@stanley2058/lilac-surface-contracts/bridge-log";
import { recordRequestLatencyStage } from "@stanley2058/lilac-surface-contracts/request-latency-trace";
import {
  conversationThreadRef,
  resolveSubagentConversation,
  selectWorkspaceSystemPrompt,
  type SubagentConversation,
} from "./bus-agent-runner/subagent-prompt";
import {
  formatToolLogPreview,
  summarizeToolFailure,
} from "@stanley2058/lilac-execution/tool-failure-logging";
import {
  LineageToolAuthority,
  resolveCorePrimaryLoadedCatalogIds,
} from "./bus-agent-runner/lineage-tool-authority";
import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import {
  nativeToolActivityDetail,
  nativeToolOnlyWaits,
  nativeToolActivityLabel,
  nativeToolActivityResult,
  type NativeToolActivityResult,
} from "@stanley2058/lilac-execution/native-activity-result";
import { debugJsonStringify, sanitizeFilenameToken } from "./bus-agent-runner/formatting";

import {
  parseCustomCommandFromRaw,
  parseDiscordInputRefFromRaw,
  getParticipantUserIdsFromRaw,
  isJobWakeRequestRaw,
  scheduledWakeFrom,
  parseRequestControlFromRaw,
  parseRequestModelOverrideFromRaw,
  parseParentChannelIdFromRaw,
  parseGuildIdFromRaw,
  getPromptMessageIdsFromRaw,
  parseRouterSessionModeFromRaw,
  parseSessionConfigIdFromRaw,
  parseSubagentMetaFromRaw,
  parseWorkflowRequestHintFromRaw,
  preserveAgentRunnerRaw,
  isRequestOfMessage,
  type AgentRunProfile,
  type AgentRunnerRaw,
  type ParsedSubagentMeta,
} from "./bus-agent-runner/raw";
import { recordFailedChildInput, recordInterruptedWork } from "./bus-agent-runner/interrupted-work";
import { messageOfDamagedRequest } from "./bus-agent-runner/damaged-requests";
import { createRequestEnds, type RequestEnd } from "./bus-agent-runner/request-ends";
import {
  createRunCheckpointWriter,
  restoredTurnMessageRef,
} from "./bus-agent-runner/run-checkpoint-writer";
import { RunNews } from "./bus-agent-runner/run-news";
import {
  type AgentOutputPublishFailed,
  createAgentOutputPublisher,
} from "./bus-agent-runner/output-publisher";
import { createTransientModelRetryController } from "./bus-agent-runner/transient-retry";
import {
  type materializeClaudeCodeRunResult,
  type MaterializedClaudeCodeRun,
} from "@stanley2058/lilac-claude-code-bridge";
import {
  buildInputCompositionLine,
  buildNoAssistantTextError,
  buildStatsLine,
  formatCallWarning,
  getStatsForNerdsOptions,
  maybeAppendWarningSummaryToUnclearError,
  summarizeCallWarnings,
  systemPromptToText,
} from "./bus-agent-runner/stats";
import {
  buildHeartbeatContextMessage,
  resolveSessionAdditionalPrompts,
} from "./bus-agent-runner/prompt-overlays";
import { maybeBuildSkillsSectionForPrimary } from "./bus-agent-runner/skills-context";
import { buildAgentRunSystemPrompt } from "./bus-agent-runner/system-prompt";
import {
  resolveSessionSafetyMode,
  type SessionSafetyMode,
} from "@stanley2058/lilac-surface-contracts/session-policy";
import type {
  AuthenticatedSurfaceOrigin,
  MsgRef,
  SurfacePrincipal,
} from "@stanley2058/lilac-surface-contracts/types";
import type { SurfaceProtocolResolver } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import { nativeFailure, NativeStoreFailure } from "@stanley2058/lilac-native-store/errors";
import type { NativeOutputPublisher } from "@stanley2058/lilac-surface-native/output";
import {
  isNativeRefusal,
  type NativeRunnerLifecycle,
  type NativeRunnerRequest,
} from "@stanley2058/lilac-surface-native/runner-port";
import { selectNativeRunMessages } from "@stanley2058/lilac-surface-native/turn-transcript";
import type { CustomCommandManager } from "@stanley2058/lilac-utils/custom-command-manager";
import { type CoreNamedClaudeRuntime } from "../../agent/core-named-continuation";
import { type CorePrimaryClaudeRuntime } from "../../agent/core-primary-continuation";
import {
  consumeAssistantTextDelta,
  consumeReasoningChunkEvent,
  createReasoningChunkState,
  createAssistantTextPartBoundaryState,
  interruptedReplyText,
  markAssistantTextPartEnded,
  markAssistantTextPartStarted,
  removeSilentAssistantTurnMessages,
  resetReasoningChunks,
} from "./bus-agent-runner/agent-event-projector";
import {
  BusAgentRunnerAuthenticationProjectionInvalid,
  type BusAgentRunnerDeliveryError,
  type BusAgentRunnerErrorProjection,
  BusAgentRunnerIntakeFailed,
  BusAgentRunnerOperationFailed,
  BusAgentRunnerQueueAttemptRouteInvalid,
  BusAgentRunnerRecoveryStopped,
  BusAgentRunnerRequestHeadersInvalid,
  type BusAgentRunnerTerminalCleanup,
  type BusAgentRunnerTerminalCleanupOperation,
  PreAgentRunCancelledError,
  ShutdownDrainingAbort,
  busAgentRunnerDeliveryDisposition,
  captureBusAgentRunnerOperation,
  projectBusAgentRunnerError,
  rethrowBusAgentRunnerPanic,
  signalBusAgentRunnerHostFailure,
  unwrapOrSignalHostFailure,
  startBusAgentRunnerTerminalCleanup,
} from "./bus-agent-runner/errors";
import {
  applyToolOutputCompactionView,
  maybeMarkOldToolOutputsCompacted,
  scrubLargeBinaryForModelView,
} from "./bus-agent-runner/tool-output-policy";
import { maybeBuildAutoInjectedThreadSearchMessages } from "./bus-agent-runner/auto-inject-thread-search";
import {
  appendGeneratedContextLineage,
  corePrimaryLineageHasCompactionCheckpoint,
  corePrimaryLineageInputEnd,
  degradeCorePrimaryLineageForMutation,
  joinCorePrimaryLineages,
  mapCorePrimaryCompactionCurrentCanonicalStart,
  persistedCompleteLineage,
  recoverCorePrimaryLineage,
  requireStoredMessageHash,
  resolveCorePrimaryTranscriptProviderState,
  resolveTerminalCorePrimaryLineage,
  validateCorePrimaryLineageAtRunnerIntake,
} from "./bus-agent-runner/lineage";
import { repairLoadedHistory } from "./bus-agent-runner/history-repair";
import {
  type AgentRunnerRetainedRequestDelivery,
  type Enqueued,
  type MissedDiscordInput,
  type QueueLifecycleAttempt,
  type SessionQueue,
  collectBufferedPromptEntriesForActiveRequest,
  enqueueResumed,
  groupQueueCancellationEntries,
  holdsAllInput,
  pendingStartupInputs,
  isCancelControlEntry,
  mergeQueuedControlsForRecovery,
  mergeQueuedForSameRequest,
  missedDiscordInput,
  nextQueuedEntry,
  postponeEntry,
  readDiscordMessageIds,
  removeQueuedEntriesByReference,
  settlesBefore,
  shouldCancelRunPolicyRequest,
  isEndedBy,
  takeRecoveredCancel,
  unconsumedControlDisposition,
} from "./bus-agent-runner/session-queue";
import {
  applyToRunningAgent,
  cancelRunningAgent,
  hasFiles,
  type RunningAgentControlTarget,
  userInputText,
} from "./bus-agent-runner/controls";
import { continueMissedSteer, type MissedSteerOutcome } from "./bus-agent-runner/missed-steer";
import { projectAssistantTextHistory } from "@stanley2058/lilac-transcript/assistant-text-history";

export class CoreStableNamedContinuationInvalid extends TaggedError(
  "CoreStableNamedContinuationInvalid",
)<{
  readonly message: string;
}> {}

export function resolveCoreStableNamedContinuation(input: {
  readonly runProfile: AgentRunProfile;
  readonly sessionId: string;
  readonly workflowPolicy: WorkflowRequestPolicy | null;
}): ResultType<
  NonNullable<WorkflowRequestPolicy["stableNamedContinuation"]> | null,
  CoreStableNamedContinuationInvalid
> {
  const identity = input.workflowPolicy?.stableNamedContinuation;
  if (!identity) return Result.ok(null);
  if (input.runProfile === "primary") {
    return Result.err(
      new CoreStableNamedContinuationInvalid({
        message: "Stable named continuation cannot authorize a primary run",
      }),
    );
  }
  if (identity.sessionId !== input.sessionId) {
    return Result.err(
      new CoreStableNamedContinuationInvalid({
        message: "Stable named continuation identity does not match the child session",
      }),
    );
  }
  return Result.ok(identity);
}

export function toIdleRetryDecision(
  backoff: ResultType<RetryBackoffAttempt | null, RetryBackoffAborted | RetryBackoffDelayFailed>,
):
  | { readonly status: "retry"; readonly attempt: RetryBackoffAttempt }
  | {
      readonly status: "fail";
      readonly reason: "aborted" | "delay-failed" | "exhausted";
    } {
  return backoff.match<
    | { readonly status: "retry"; readonly attempt: RetryBackoffAttempt }
    | {
        readonly status: "fail";
        readonly reason: "aborted" | "delay-failed" | "exhausted";
      }
  >({
    ok: (attempt) =>
      attempt === null ? { status: "fail", reason: "exhausted" } : { status: "retry", attempt },
    err: (error) => {
      switch (error._tag) {
        case "RetryBackoffAborted":
          return { status: "fail", reason: "aborted" };
        case "RetryBackoffDelayFailed":
          return { status: "fail", reason: "delay-failed" };
      }
    },
  });
}

export function settleStoredMessageIdentityRemember(
  result: ResultType<void, StoredMessageProjectionError>,
): void {
  if (result.isErr()) signalBusAgentRunnerHostFailure(result.error);
}

export async function projectTranscriptMessagesForPersistence(input: {
  readonly identityProjection: StoredMessageIdentityProjectionV1;
  readonly providerMessages: readonly (ModelMessage | StoredMessageV1)[];
  readonly blobStore: BlobStore;
  readonly transcriptStore: TranscriptStore;
}): Promise<StoredMessageV1[]> {
  const retainUploadedFile = input.transcriptStore.putCoreOwnedBlob;
  if (!retainUploadedFile) {
    return signalBusAgentRunnerHostFailure(
      new Error("Transcript store cannot retain provider file blobs"),
    );
  }
  const projected = await input.identityProjection.projectForPersistence({
    providerMessages: input.providerMessages,
    blobStore: input.blobStore,
    retainUploadedFile: (file) =>
      retainUploadedFile
        .call(input.transcriptStore, {
          blob: file.blob,
          mediaType: file.mediaType,
          filename: defaultStoredBlobFilename(file),
        })
        .map(() => undefined)
        .mapError(
          (error) =>
            new StoredMessageProjectionError({
              message: `Provider file blob could not be retained: ${error.message}`,
            }),
        ),
  });
  const projection = unwrapOrSignalHostFailure(projected);
  return projection.messages;
}

function getSubagentOkFromResult(event: { readonly result: unknown }): boolean | null {
  const { result } = event;
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const v = (result as Record<string, unknown>)["ok"];
  return typeof v === "boolean" ? v : null;
}

function decodeDeferredSubagentAcceptedResult(event: { readonly result: unknown }): {
  ok: true;
  mode: "deferred";
  status: "accepted";
  sessionName: string;
} | null {
  const { result } = event;
  if (!isRecord(result)) return null;
  const sessionName = result["sessionName"];
  if (
    result["ok"] !== true ||
    result["mode"] !== "deferred" ||
    result["status"] !== "accepted" ||
    typeof sessionName !== "string"
  ) {
    return null;
  }
  return { ok: true, mode: "deferred", status: "accepted", sessionName };
}

function buildSubagentResultToolCallId(seed: string): string {
  return buildSyntheticToolCallId({
    prefix: "subagent_result",
    seed,
  });
}

function buildCustomCommandToolCallId(requestId: string, name: string): string {
  return buildSyntheticToolCallId({
    prefix: CUSTOM_COMMAND_TOOL_NAME,
    seed: `${requestId}:${name}`,
  });
}

function formatCompactCount(count: number | undefined): string {
  if (typeof count !== "number" || !Number.isFinite(count)) return "?";
  return String(Math.max(0, Math.trunc(count)));
}

export function formatAutoCompactionToolDisplay(
  input:
    | { phase: "start"; messageCountBefore: number }
    | {
        phase: "end";
        ok: boolean;
        messageCountBefore: number;
        messageCountAfter?: number;
      },
): string {
  if (input.phase === "start") {
    return `compact context (${formatCompactCount(input.messageCountBefore)} msgs)`;
  }

  if (!input.ok) return "compact context failed";

  return `compact context (${formatCompactCount(input.messageCountBefore)}->${formatCompactCount(input.messageCountAfter)} msgs)`;
}

function buildCustomCommandMessages(params: {
  toolCallId: string;
  name: string;
  args: readonly unknown[];
  prompt?: string;
  text: string;
  source: "text" | "discord-slash";
  output: CustomCommandResult;
  provider: string;
}): ModelMessage[] {
  return [
    buildGeneratedMessage({
      kind: "custom_command_result",
      id: params.toolCallId,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            name: params.name,
            args: params.args,
            prompt: params.prompt,
            text: params.text,
            source: params.source,
          }),
        },
        ...customCommandUserContent(params.output, params.provider),
      ],
    }),
  ];
}

export function buildCustomCommandFailureFinalText(params: {
  commandText: string;
  normalizedOutput: CustomCommandResult;
}): string {
  const normalizedError =
    params.normalizedOutput.type === "error-text"
      ? params.normalizedOutput.value
      : "Custom command failed.";
  return `Error running ${params.commandText}: ${normalizedError}`;
}

export function buildDeferredSubagentResultMessages(
  completion: WorkflowLiveParentCompletion,
): ModelMessage[] {
  const payload = {
    ok: completion.ok,
    mode: "deferred" as const,
    status: completion.status,
    workflowRunId: completion.runId,
    profile: completion.profile,
    sessionName: completion.sessionName,
    finalText: completion.finalText,
    ...(completion.detail ? { detail: completion.detail } : {}),
  };

  return [
    buildGeneratedMessage({
      kind: "subagent_completion",
      id: completion.runId,
      content: JSON.stringify(payload),
    }),
  ];
}

function buildDeferredSubagentDisplay(completion: WorkflowLiveParentCompletion): string {
  return `subagent (${completion.profile}; ${completion.status})`;
}

function hasToolResult(messages: readonly ModelMessage[], toolCallId: string): boolean {
  return messages.some(
    (message) =>
      message.role === "tool" &&
      message.content.some((part) => part.type === "tool-result" && part.toolCallId === toolCallId),
  );
}

function hasSubagentResult(
  messages: readonly ModelMessage[],
  { runId, parentToolCallId, isAwaited }: WorkflowLiveParentCompletionIdentity,
): boolean {
  for (const message of messages) {
    const generated = generatedMessageMetadata(message);
    if (generated?.kind === "subagent_completion" && generated.id === runId) return true;
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type !== "tool-result") continue;
      // An interrupted call has an error for its result, which says nothing of the subagent.
      if (
        isAwaited &&
        part.toolCallId === parentToolCallId &&
        !part.output.type.startsWith("error-")
      ) {
        return true;
      }
      if (
        part.toolName === "subagent_result" &&
        part.output.type === "json" &&
        isRecord(part.output.value) &&
        part.output.value["workflowRunId"] === runId
      ) {
        return true;
      }
    }
  }
  return false;
}

function closeLegacyDeferredSubagentCalls(
  messages: readonly ModelMessage[],
  runId: string,
): ModelMessage[] {
  const closures: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== "tool-call" || part.toolName !== "subagent_result") continue;
      if (!isRecord(part.input) || part.input["workflowRunId"] !== runId) continue;
      if (hasToolResult(messages, part.toolCallId)) continue;
      closures.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolName: part.toolName,
            toolCallId: part.toolCallId,
            output: {
              type: "text",
              value: "Completion delivered in the following generated user message.",
            },
          },
        ],
      });
    }
  }
  return closures;
}

export function planDeferredSubagentBoundary(input: {
  canonicalMessages: readonly ModelMessage[];
  modelInputMessages: readonly ModelMessage[];
  completions: readonly WorkflowLiveParentCompletion[];
}): {
  append: ModelMessage[];
  consumedRunIds: string[];
  forceNextTurn: boolean;
} {
  const consumedRunIds = input.completions
    .filter((completion) => hasSubagentResult(input.modelInputMessages, completion))
    .map((completion) => completion.runId);
  const consumed = new Set(consumedRunIds);
  const unconsumed = input.completions.filter((completion) => !consumed.has(completion.runId));
  const append = unconsumed.flatMap((completion) => {
    if (hasSubagentResult(input.canonicalMessages, completion)) return [];
    return [
      ...closeLegacyDeferredSubagentCalls(input.canonicalMessages, completion.runId),
      ...buildDeferredSubagentResultMessages(completion),
    ];
  });

  return {
    append,
    consumedRunIds,
    forceNextTurn: unconsumed.length > 0,
  };
}

function buildHeartbeatHandoffRequestId(requestId: string, messageId: string): string {
  return `${requestId}:heartbeat-handoff:${messageId}`;
}

/**
 * Undefined when nothing tells which send posted the message. One tool call can send several
 * messages, and its result tells them apart only when none of them failed.
 */
function handoffOfSentMessage(
  sends: readonly HeartbeatSendHandoff[],
  sentMessages: readonly MsgRef[],
  index: number,
): HeartbeatSendHandoff | undefined {
  const resultNames = (send: HeartbeatSendHandoff, { messageId }: MsgRef) =>
    send.toolResult.includes(messageId);
  const message = sentMessages[index]!;
  const named = sends.filter((send) => resultNames(send, message));
  if (named.length === 0) return sends.length === sentMessages.length ? sends[index] : undefined;
  const posted = sentMessages.filter((other) => resultNames(named[0]!, other));
  return named.length === posted.length ? named[posted.indexOf(message)] : undefined;
}

export function persistHeartbeatSurfaceHandoffs(params: {
  logger: ReturnType<typeof createLogger>;
  transcriptStore: TranscriptStore;
  requestId: string;
  requestClient: AdapterPlatform;
  sessionId: string;
  modelLabel: string;
  responseMessages: readonly ModelMessage[];
}): void {
  if (!isHeartbeatSessionId(params.sessionId)) return;

  const refs = params.transcriptStore.listSurfaceMessagesForRequest?.({
    requestId: params.requestId,
  });
  const extracted = extractHeartbeatSurfaceSendHandoffs(params.responseMessages);
  const fallback = buildHeartbeatHandoffTranscript(params.responseMessages);
  if (!fallback) return;

  if (extracted.length > 0) {
    const deferredMessages = projectStoredMessagesV1(fallback.messages);
    const saved = deferredMessages.andThen((messages) =>
      params.transcriptStore.saveRequestTranscript({
        requestId: heartbeatDeferredHandoffRequestId(params.requestId),
        sessionId: HEARTBEAT_HANDOFF_SESSION_ID,
        requestClient: params.requestClient,
        messages,
        finalText: extracted
          .map((handoff) => handoff.finalText)
          .filter(Boolean)
          .join("\n\n"),
        modelLabel: params.modelLabel,
      }),
    );
    saved.match({
      ok: () => undefined,
      err: (error) =>
        params.logger.warn(
          "deferred heartbeat handoff persistence failed",
          formatBridgeTaggedErrorForLog(error, { requestId: params.requestId }),
        ),
    });
  }
  if (!refs || refs.length === 0) return;

  if (extracted.length !== refs.length) {
    params.logger.warn("heartbeat handoff transcript count mismatch", {
      requestId: params.requestId,
      linkedSurfaceMessages: refs.length,
      detectedSends: extracted.length,
    });
  }

  for (const [index, ref] of refs.entries()) {
    const handoff = handoffOfSentMessage(extracted, refs, index) ?? fallback;
    const handoffRequestId = buildHeartbeatHandoffRequestId(params.requestId, ref.messageId);

    const storedHandoff = projectStoredMessagesV1(handoff.messages);
    if (storedHandoff.isErr()) {
      params.logger.warn(
        "heartbeat handoff transcript projection failed",
        formatBridgeTaggedErrorForLog(storedHandoff.error, {
          requestId: handoffRequestId,
        }),
      );
      continue;
    }
    const saved = params.transcriptStore.saveRequestTranscript({
      requestId: handoffRequestId,
      sessionId: HEARTBEAT_HANDOFF_SESSION_ID,
      requestClient: params.requestClient,
      messages: storedHandoff.value,
      finalText: handoff.finalText,
      modelLabel: params.modelLabel,
    });
    if (saved.isErr()) {
      params.logger.warn(
        "heartbeat handoff transcript persistence failed",
        formatBridgeLogContext({
          requestId: handoffRequestId,
          errorTag: saved.error.name,
          errorMessage: saved.error.message,
        }),
      );
      continue;
    }
    params.transcriptStore.linkSurfaceMessagesToRequest({
      requestId: handoffRequestId,
      created: [ref],
      last: ref,
      fromRequestId: params.requestId,
    });
  }
}

/** `joining-input` shares the ID of a request that runs or waits; `unmatched-control` has no target. */
type FailedIntakeKind = "request" | "joining-input" | "unmatched-control";
type AgentOutputHeaders = Parameters<typeof createAgentOutputPublisher>[0]["headers"];

const INTAKE_FAILED_TEXT = "I could not process your message. Please send it again.";

export type BusAgentRunnerRequestDelivery = Pick<
  RequestDeliveryCoordinator<
    CorePreparedRequestEnvelope,
    CoreAcceptedRequestWork,
    CoreRequestOutputMetadata
  >,
  | "handleDelivery"
  | "hasEnded"
  | "loadAccepted"
  | "replaceAcceptedWork"
  | "terminalize"
  | "unfinishedPeers"
  | "hasRequestOutcome"
>;

const AGENT_TIMEOUT_ABORT_GRACE_MS = 5_000;
const TERMINAL_CLEANUP_SHUTDOWN_WAIT_MS = 4_000;
const SHUTDOWN_ABORT_GRACE_MS = 500;
const COMPACTED_TOOL_CALL_SESSION_LIMIT = 1_000;
const LIVE_PARENT_RECONCILE_MS = 1_000;
const STORAGE_RETRY_LIMIT_MS = 15_000;
const NATIVE_REJECTION = { kind: "cancelled", code: "native-admission-rejected" } as const;
const SUBAGENT_RESULT_MATERIALIZATION_ATTEMPTS = 3;
const HEARTBEAT_COMPACTION_TOKENS = 200_000;
const WORKFLOW_REQUEST_CLAIM_HEARTBEAT_MS = 10_000;

function toolCallIdsFromMessages(messages: readonly ModelMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant" || typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type === "tool-call") ids.add(part.toolCallId);
    }
  }
  return ids;
}

export class AgentRunModelSelectionInvalid extends TaggedError("AgentRunModelSelectionInvalid")<{
  readonly message: string;
}> {}

export class SubagentPermissionProfileNotConfigured extends TaggedError(
  "SubagentPermissionProfileNotConfigured",
)<{
  readonly message: string;
}> {}

type AgentRunModelResolutionError =
  | AgentRunModelSelectionInvalid
  | AgentProviderOptionsInvalid
  | SubagentPermissionProfileNotConfigured
  | ModelResolutionFailed;

function withRequestedProviderOptions(
  head: ResolvedModelRef,
  options: JSONObject | undefined,
): ResultType<ResolvedModelRef, AgentProviderOptionsInvalid> {
  if (!options) return Result.ok(head);
  return parseAgentProviderOptions(head.provider, options).map((requested) => {
    if (Object.keys(requested).length === 0) return head;
    const providerOptions = { ...head.providerOptions };
    for (const [namespace, value] of Object.entries(requested)) {
      providerOptions[namespace] = { ...providerOptions[namespace], ...value };
    }
    return { ...head, providerOptions };
  });
}

export function resolveAgentRunModelResult(params: {
  cfg: CoreConfig;
  runProfile: AgentRunProfile;
  requestModelOverride?: string;
  reasoningOverride?: ModelReasoningEffort;
  /** For the head model's provider, validated against its schema. */
  providerOptionsOverride?: JSONObject;
  resolvedModelRequest?: DurableResolvedModelRequest;
}): ResultType<ResolvedModelPlan, AgentRunModelResolutionError> {
  if (params.resolvedModelRequest) {
    const plan = fromDurableResolvedModelPlanResult(
      params.resolvedModelRequest,
      openAICompatibleServersOf(params.cfg),
    );
    return plan.map((value) =>
      params.reasoningOverride ? withModelPlanReasoning(value, params.reasoningOverride) : value,
    );
  }

  if (
    params.runProfile !== "primary" &&
    resolveSubagentPermissionProfileName(params.cfg, params.runProfile) === undefined
  ) {
    return Result.err(
      new SubagentPermissionProfileNotConfigured({
        message: `Subagent permission profile '${params.runProfile}' is not configured`,
      }),
    );
  }

  if (
    params.cfg.configVersion === 3 &&
    params.runProfile !== "primary" &&
    params.requestModelOverride &&
    !findCatalogModel(params.cfg, params.requestModelOverride)
  )
    return Result.err(
      new AgentRunModelSelectionInvalid({
        message: "Selected model is unavailable in the configured catalog",
      }),
    );
  if (
    params.cfg.configVersion !== 3 &&
    params.runProfile !== "primary" &&
    params.requestModelOverride
  ) {
    const selectedPreset = params.cfg.models.def[params.requestModelOverride];
    if (!selectedPreset || params.requestModelOverride.includes("/")) {
      return Result.err(
        new AgentRunModelSelectionInvalid({
          message: `Subagent model override must be a models.def alias (got '${params.requestModelOverride}')`,
        }),
      );
    }
    if (selectedPreset.agentCanSelect !== true) {
      return Result.err(
        new AgentRunModelSelectionInvalid({
          message: `Subagent model alias '${params.requestModelOverride}' is not available for agent selection`,
        }),
      );
    }
  }

  const applyHeadReasoning = (head: ResolvedModelRef): ResolvedModelRef =>
    params.reasoningOverride ? { ...head, reasoning: params.reasoningOverride } : head;

  const resolved = params.requestModelOverride
    ? resolveModelPlanResult(params.cfg, {
        head: { model: params.requestModelOverride },
        fallback: [],
        headSource: "cmd.request.message.modelOverride",
        fallbackSource: "cmd.request.message.modelOverride.fallback",
      })
    : resolveModelPlanResult(params.cfg, {
        head: params.cfg.models.main,
        fallback: [],
        headSource: "models.main.model",
        fallbackSource: "models.main.fallback",
      });
  const fallbacks = resolveAgentRunModelFallbacksResult(params);
  return Result.all([resolved, fallbacks]).andThen(([plan, fallbackValues]) =>
    withRequestedProviderOptions(applyHeadReasoning(plan.head), params.providerOptionsOverride).map(
      (head) => ({ head, fallbacks: fallbackValues }),
    ),
  );
}

export function resolveAgentRunModel(params: {
  cfg: CoreConfig;
  runProfile: AgentRunProfile;
  requestModelOverride?: string;
  reasoningOverride?: ModelReasoningEffort;
  providerOptionsOverride?: JSONObject;
  resolvedModelRequest?: DurableResolvedModelRequest;
}): ResolvedModelPlan {
  const resolved = resolveAgentRunModelResult(params);
  return unwrapOrSignalHostFailure(resolved);
}

type AgentRunFallbackSource = {
  entries: readonly ConfiguredModelChainEntry[];
  source: string;
};

function resolveAgentRunFallbackSource(params: {
  cfg: CoreConfig;
  requestModelOverride?: string;
}): AgentRunFallbackSource | null {
  if (params.requestModelOverride) {
    if (params.requestModelOverride.includes("/")) {
      return {
        entries: [],
        source: "cmd.request.message.modelOverride.fallback",
      };
    }
    const preset = params.cfg.models.def[params.requestModelOverride];
    if (!preset) return null;
    return {
      entries: preset.fallback ?? [],
      source: `models.def.${params.requestModelOverride}.fallback`,
    };
  }

  const slotConfig = params.cfg.models.main;
  if (slotConfig.fallback !== undefined) {
    return { entries: slotConfig.fallback, source: "models.main.fallback" };
  }
  const preset = slotConfig.model.includes("/")
    ? undefined
    : params.cfg.models.def[slotConfig.model];
  if (!slotConfig.model.includes("/") && !preset) return null;
  return {
    entries: preset?.fallback ?? [],
    source: `models.def.${slotConfig.model}.fallback`,
  };
}

export function resolveAgentRunModelFallbacksResult(params: {
  cfg: CoreConfig;
  runProfile: AgentRunProfile;
  requestModelOverride?: string;
  reasoningOverride?: ModelReasoningEffort;
}): ResultType<readonly ResolvedModelRef[], ModelResolutionFailed> {
  const fallbackSource = resolveAgentRunFallbackSource(params);
  if (!fallbackSource) return Result.ok([]);
  const resolved = resolveModelChainResult(
    params.cfg,
    fallbackSource.entries,
    fallbackSource.source,
  );
  return resolved.map((fallbacks) =>
    params.reasoningOverride
      ? fallbacks.map((fallback) => ({
          ...fallback,
          reasoning: params.reasoningOverride,
        }))
      : fallbacks,
  );
}

export function resolveAgentRunModelFallbacks(params: {
  cfg: CoreConfig;
  runProfile: AgentRunProfile;
  requestModelOverride?: string;
  reasoningOverride?: ModelReasoningEffort;
}): readonly ResolvedModelRef[] {
  return adaptToolResultToHost(resolveAgentRunModelFallbacksResult(params));
}

export class WorkflowDispatchPolicyMismatch extends TaggedError("WorkflowDispatchPolicyMismatch")<{
  readonly message: string;
}> {}

export function assertWorkflowDispatchPolicy(
  workflowPolicy: WorkflowRequestPolicy,
  subagentMeta: ParsedSubagentMeta,
): ResultType<void, WorkflowDispatchPolicyMismatch> {
  if (workflowPolicy.profile !== subagentMeta.profile) {
    return Result.err(
      new WorkflowDispatchPolicyMismatch({
        message: "Workflow request profile envelope does not match the runner profile",
      }),
    );
  }
  if ((workflowPolicy.reasoning ?? null) !== (subagentMeta.reasoning ?? null)) {
    return Result.err(
      new WorkflowDispatchPolicyMismatch({
        message: "Workflow request reasoning does not match the approved operation policy",
      }),
    );
  }
  return Result.ok(undefined);
}

type Level1ToolAuthorityTarget = Pick<AiSdkPiAgent<ToolSet>, "setTools" | "setActiveTools">;

export function selectedLevel1ToolNames(
  toolset: BuiltLevel1Toolset,
  selectedCatalogIds: readonly string[],
): ReadonlySet<string> {
  const selected = new Set(selectedCatalogIds);
  const active = new Set(toolset.directToolNames);
  for (const entry of toolset.catalog) {
    if (selected.has(entry.stableId)) active.add(entry.modelName);
  }
  return active;
}

export function shouldLogLevel1ToolCompletionAtInfo(
  toolName: string,
  catalog: BuiltLevel1Toolset["catalog"],
): boolean {
  return (
    toolName === "find_tools" ||
    catalog.some((entry) => entry.source === "mcp" && entry.modelName === toolName)
  );
}

export async function refreshSelectedLevel1Tools(params: {
  target: Pick<Level1ToolAuthorityTarget, "setActiveTools">;
  toolset: BuiltLevel1Toolset;
  listSelectedCatalogIds: () => readonly string[];
}): Promise<BuiltLevel1Toolset> {
  const toolset = params.toolset;
  const activeToolNames = selectedLevel1ToolNames(toolset, params.listSelectedCatalogIds());
  params.target.setActiveTools(activeToolNames);
  return toolset;
}

export function isActiveRuntimeModelCompatible(input: {
  readonly activeSpec: string;
  readonly activeReasoning: ModelReasoningEffort | undefined;
  readonly activeFamily: HistoryProviderState["lastFamily"];
  readonly requested: ResolvedModelRef;
}): boolean {
  return (
    input.activeSpec === input.requested.spec &&
    input.activeReasoning === input.requested.reasoning &&
    input.activeFamily === classifyHistoryProviderFamily({ type: input.requested.provider })
  );
}

export function shouldQueueIncompatibleActiveRuntimeModel(input: {
  readonly activeSpec: string;
  readonly activeReasoning: ModelReasoningEffort | undefined;
  readonly activeFamily: HistoryProviderState["lastFamily"];
  readonly requested: ResolvedModelRef;
}): boolean {
  return !isActiveRuntimeModelCompatible(input);
}

export function deriveModelChangingRequestId(input: {
  readonly requestId: string;
  readonly authenticatedOrigin?: AuthenticatedSurfaceOrigin;
}): string {
  const messageRef = input.authenticatedOrigin?.messageRef;
  if (messageRef) {
    return `${messageRef.platform}:${messageRef.channelId}:${messageRef.messageId}`;
  }
  return `${input.requestId}:model-turn:${crypto.randomUUID()}`;
}

function projectDurableWorkflowRequestIdentity(input: {
  readonly projection: AuthenticatedRequestProjection;
  readonly raw: AgentRunnerRaw | undefined;
  readonly store?: DurableWorkflowStore;
}): AuthenticatedRequestProjection {
  if (input.projection.requestClient !== "unknown" || !input.store) return input.projection;
  const hint = parseWorkflowRequestHintFromRaw(input.raw);
  if (!hint) return input.projection;
  const authorized = input.store.authorizeWorkflowRequest({
    requestId: input.projection.requestId,
    sessionId: input.projection.sessionId,
    platform: input.projection.requestClient,
  });
  if (
    !authorized ||
    authorized.policy.runId !== hint.runId ||
    authorized.policy.operationId !== hint.operationId ||
    authorized.policy.dispatchEpoch !== hint.dispatchEpoch
  ) {
    return input.projection;
  }
  const origin = authorized.policy.originSession;
  const authenticatedOrigin = projectAuthorizedWorkflowOrigin(origin);
  return {
    ...input.projection,
    source: "internal-delegated",
    ...(authenticatedOrigin ? { authenticatedOrigin } : {}),
    authenticationMetadataKind: authenticatedOrigin ? "origin" : "absent",
    verifiedIngress: false,
  };
}

function projectAuthorizedWorkflowOrigin(origin: {
  readonly client: AdapterPlatform | null;
  readonly sessionId: string | null;
  readonly userId: string | null;
}): AuthenticatedSurfaceOrigin | undefined {
  if (!origin.client || !origin.sessionId || !origin.userId) return undefined;
  const protocol = getBuiltinSurfaceProtocol(origin.client);
  if (!protocol) return undefined;
  return {
    platform: protocol.platform,
    userId: origin.userId,
    sessionRef: protocol.refs.createSessionRef(origin.sessionId),
  } as AuthenticatedSurfaceOrigin;
}

export type AgentRunnerActiveWork = {
  requestId: string;
  requestClient: AdapterPlatform;
  runProfile: AgentRunProfile;
  phase: "preparing" | "model" | "tool";
  runAgeMs: number;
  tools: readonly {
    toolCallId: string;
    toolName: string;
    ageMs: number;
  }[];
};

export function formatBusAgentRunnerDrainFailureForLog(
  error: unknown,
  context: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string | number | boolean | null | undefined>> {
  return formatBridgeTaggedErrorForLog(error, context, {
    errorTag: "BusAgentRunnerDrainFailed",
    errorMessage: "Agent runner session queue drain failed",
  });
}

function lastAssistantText(messages: readonly ModelMessage[]): string | undefined {
  const last = messages.at(-1);
  if (last?.role !== "assistant") return undefined;
  if (typeof last.content === "string") return last.content;
  return last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n");
}

function assistantTextParts(message: ModelMessage | undefined) {
  if (message?.role !== "assistant") return [];
  if (typeof message.content === "string") return [{ text: message.content, phase: undefined }];
  return message.content.flatMap((part) =>
    part.type === "text"
      ? [{ text: part.text, phase: openAIMessagePhase(part.providerOptions) }]
      : [],
  );
}

function recoveredTexts({
  finishedReply,
  checkpointMessages,
}: NonNullable<Enqueued["recovery"]>): string[] | undefined {
  if (!finishedReply) return undefined;
  const parts = checkpointMessages.flatMap((message, index) => {
    // A run takes back the text of a turn that skips the reply.
    const isReply =
      index >= finishedReply.start && !completedSkipReply(checkpointMessages, index + 2);
    return isReply ? assistantTextParts(message) : [];
  });
  return [finishedReply.text, ...parts.map(({ text }) => text)];
}

function finalAnswerOf(message: ModelMessage | undefined): string | undefined {
  const parts = assistantTextParts(message).filter(({ phase }) => phase === "final_answer");
  return parts.length > 0 ? parts.map(({ text }) => text).join("") : undefined;
}

function noteQuestionProgress(run: { lastProgressAt?: number }, calls: readonly QuestionCall[]) {
  for (const call of calls) {
    if (call.state !== "answered" && call.state !== "cancelled") continue;
    run.lastProgressAt = Math.max(run.lastProgressAt ?? call.updatedAt, call.updatedAt);
  }
}

export async function startBusAgentRunner(params: {
  questions?: QuestionService;
  jobs?: JobService;
  bus: LilacBus;
  blobStore: BlobStore;
  resourceAccess?: Pick<ResourceAccess, "describe" | "open">;
  requestDelivery?: BusAgentRunnerRequestDelivery;
  /** Numbers the runs whose answers a relay posts. Without it, the relay tells them apart by time. */
  answers?: DisruptionStore &
    Pick<SqliteAnswerStore, "get" | "beginRun" | "numberUnstoredRun" | "beginUnstoredRun">;
  onRequestSettled?: (requestDeliveryId: string) => void;
  /** Without it, an input that missed its request stays accepted until a start that has it. */
  resubmitMissedInput?: DiscordRequestRouter["resubmitMissedInput"];
  resubmitMissedScheduledRun?: DiscordRequestRouter["resubmitMissedScheduledRun"];
  /** The time between two attempts of a write or read that a store refused. */
  retryClock?: RetryClock;
  createNativeOutput?: (input: {
    readonly getSafetyMode: () => SessionSafetyMode | undefined;
    readonly requestId: string;
    readonly sessionId: string;
    readonly requestClient: AdapterPlatform;
    readonly raw: AgentRunnerRaw | undefined;
    readonly recovering: boolean;
    readonly recoveryOutputFrontier?: NativeOutputFrontier;
    /** The stored reply as a whole, and each of its messages. */
    readonly recoveredTexts?: readonly string[];
    readonly workflowRunId?: string;
    readonly prompt: string;
  }) => NativeOutputPublisher | undefined;
  nativeExecution?: NativeRunnerLifecycle;
  nativeResourceAccess?: (
    request: NativeRunnerRequest,
  ) => Pick<ResourceAccess, "describe" | "open">;
  nativeConversationThreads?: (request: NativeRunnerRequest) => ConversationThreadToolService;
  agentRunJournal?: Pick<
    AgentRunJournal,
    "openRun" | "writeCheckpoint" | "markTerminal" | "resetRun" | "removeReconciled"
  > &
    Partial<Pick<AgentRunJournal, "promotePreviousCheckpoint">>;
  subscriptionId: string;
  config?: CoreConfig;
  pluginManager: CoreToolPluginManager;
  customCommands?: CustomCommandManager;
  conversationThreads?: ConversationThreadToolService;
  cwd?: string;
  transcriptStore?: TranscriptStore;
  toolResultArtifacts?: ToolResultArtifactStore & ToolResultArtifactSteps;
  workflowLiveParentBridge?: WorkflowLiveParentBridge;
  workflowSubagentDispatcher?: WorkflowSubagentDispatcher;
  durableWorkflowStore?: DurableWorkflowStore;
  projectAuthenticatedRequest?: (
    message: Extract<
      DecodedLilacMessageForTopic<"cmd.request">,
      { type: typeof lilacEventTypes.CmdRequestMessage }
    >,
  ) => ResultType<
    AuthenticatedRequestProjection | undefined,
    AuthenticatedRequestProjectionInvalid
  >;
  requestMessageCache?: RequestMessageCache;
  surfaceProtocolResolver?: SurfaceProtocolResolver;
  startPaused?: boolean;
  beforeRequestIntake?: (
    message: DecodedLilacMessageForTopic<"cmd.request">,
  ) => void | Promise<void>;
  /** Resolve trusted stored Discord hierarchy for config inheritance and safety policy. */
  resolveDiscordSessionContext?: (sessionId: string) =>
    | {
        parentChannelId: string | null;
        guildId: string | null;
      }
    | undefined;
  issueControlCapability?: (input: {
    requestId: string;
    sessionId: string;
    requestClient: AdapterPlatform;
    profile: AgentRunProfile;
    canonicalCwd: string;
    safetyMode: SessionSafetyMode;
    expiresAt: number;
    authenticatedOrigin?: AuthenticatedSurfaceOrigin;
    verifiedIngress?: boolean;
  }) =>
    | {
        capability: string;
        principal: SurfacePrincipal | null;
        authenticatedOrigin?: AuthenticatedSurfaceOrigin | null;
        safetyMode?: SessionSafetyMode;
      }
    | Promise<{
        capability: string;
        principal: SurfacePrincipal | null;
        authenticatedOrigin?: AuthenticatedSurfaceOrigin | null;
        safetyMode?: SessionSafetyMode;
      }>;
  issueHeartbeatCapability?: (input: {
    profile: AgentRunProfile;
    requestId: string;
    sessionId: string;
    requestClient: AdapterPlatform;
    canonicalCwd: string;
    expiresAt: number;
  }) => string | Promise<string>;
  expireControlCapability?: (requestId: string) => void;
  /** Injection seam for deterministic model transports. */
  createAgent?: (options: AiSdkPiAgentOptions<ToolSet>) => AiSdkPiAgent<ToolSet>;
  /** Injection seam for deterministic coverage. */
  materializeClaudeCodeRun?: (
    options: Parameters<typeof materializeClaudeCodeRunResult>[0],
  ) => Promise<MaterializedClaudeCodeRun>;
  reportFatalPanic: (panic: Panic) => void;
}) {
  const { bus, subscriptionId } = params;
  const runnerStartedAt = Date.now();

  const logger = createLogger({
    module: "bus-agent-runner",
  });
  const storedMessageIdentity = createStoredMessageIdentityProjectionV1();

  let cfg = params.config ?? (await getCoreConfig());
  let coreConfigReloadHadError = false;
  let lastCoreConfigReloadError: string | null = null;

  async function reloadCoreConfigIfNeeded(): Promise<void> {
    if (params.config) return;

    const loaded = await captureBusAgentRunnerOperation("core config reload", getCoreConfig);
    if (loaded.isErr()) {
      const message = loaded.error.message;
      if (!coreConfigReloadHadError || lastCoreConfigReloadError !== message) {
        logger.warn(
          "core-config reload failed; using last known config",
          formatBridgeTaggedErrorForLog(loaded.error, {
            path: "core-config.yaml",
          }),
        );
      }
      coreConfigReloadHadError = true;
      lastCoreConfigReloadError = message;
    } else {
      cfg = loaded.value;
      if (coreConfigReloadHadError) {
        logger.info("core-config reload recovered", {
          path: "core-config.yaml",
        });
      }
      coreConfigReloadHadError = false;
      lastCoreConfigReloadError = null;
    }
  }
  const cwd = params.cwd ?? process.env.LILAC_WORKSPACE_DIR ?? process.cwd();
  const workflowRunnerOwnerId = `agent-runner:${process.pid}:${crypto.randomUUID()}`;

  const bySession = new Map<string, SessionQueue>();
  const compactedToolCallIdsBySession = new Map<string, Set<string>>();
  const sessionControlOperations = new Map<string, Promise<void>>();
  const nativeBlockedSessions = new Set<string>();
  // Only drains that dequeued work are tracked; a run's drain stays tracked until it settles.
  const sessionDrainOperations = new Map<string, Set<Promise<void>>>();
  const allSessionDrainOperations = (): Promise<void>[] =>
    [...sessionDrainOperations.values()].flatMap((operations) => [...operations]);
  const cancelledByRequestId = new Set<string>();
  const reservedQueueEntries = new Set<Enqueued>();
  /** Deliveries that a handler of the bus works on now. */
  const intakes = new Set<string>();
  type IntakeEnd = Promise<ResultType<void, BusAgentRunnerDeliveryError>>;
  const endingIntakes = new Map<string, IntakeEnd>();
  const queueLifecycleAttempts = new Map<string, QueueLifecycleAttempt>();
  const shutdownAbortRequestIds = new Set<string>();
  const requestMessageCache = params.requestMessageCache ?? createRequestMessageCache();
  let draining = false;
  let stopped = false;
  let terminalPanic: Panic | null = null;
  let terminalPanicReported = false;
  let terminalCleanupOperations: readonly BusAgentRunnerTerminalCleanupOperation[] = [];
  let terminalCleanupCompletion: Promise<void> | null = null;
  let runnerActivated = params.startPaused !== true;
  let runnerAdmissionStopped = false;
  let resolveRunnerAdmission: ((outcome: "active" | "stopped") => void) | null = null;
  const runnerActivation = runnerActivated
    ? Promise.resolve("active" as const)
    : new Promise<"active" | "stopped">((resolve) => {
        resolveRunnerAdmission = resolve;
      });
  const activateRunnerAdmission = (): void => {
    if (runnerActivated || runnerAdmissionStopped) return;
    runnerActivated = true;
    resolveRunnerAdmission?.("active");
    resolveRunnerAdmission = null;
  };
  const stopRunnerAdmission = (): void => {
    if (runnerActivated || runnerAdmissionStopped) return;
    runnerAdmissionStopped = true;
    resolveRunnerAdmission?.("stopped");
    resolveRunnerAdmission = null;
  };
  const reportFatalPanic = (panic: Panic): void => {
    terminalPanic ??= panic;
    if (terminalPanicReported) return;
    terminalPanicReported = true;
    params.reportFatalPanic(panic);
  };

  const runCheckpointWriter = createRunCheckpointWriter({
    params,
    logger,
    bySession,
    reportFatalPanic,
  });
  const {
    releaseRunCheckpointBlobs,
    openRunJournal,
    enqueueRunCheckpoint,
    flushRunCheckpointWriter,
    stopRunCheckpointWriters,
    materializePreviousRunCheckpoint,
    installPreviousRunCheckpoint,
    fallBackRunCheckpointToAcceptedWork,
    markRunTerminal,
  } = runCheckpointWriter;

  /** A run repeats what a store does not take or give for this long, and then leaves its request accepted. */
  const storageRetries = new RetryBudget(params.retryClock, STORAGE_RETRY_LIMIT_MS);
  const unstoredAnswers = new Map<string, NewAnswerRun & { readonly isNumbered: boolean }>();
  /** The next start reads what waits for the end of a request, because a stop closes the stores of the listeners. */
  function onRequestSettled(requestDeliveryId: string): void {
    if (!stopped) params.onRequestSettled?.(requestDeliveryId);
  }

  const requestEnds = createRequestEnds({
    requestDelivery: params.requestDelivery,
    journal: runCheckpointWriter.journal,
    storeAnswerRun,
    releaseRunCheckpointBlobs,
    onRequestSettled,
    supervise: (repetition) => void ignoreDetachedFailure(superviseDetachedOperation(repetition)),
    logger,
    clock: params.retryClock,
  });

  function rejectedNativeInput(requestDeliveryId: string): NonNullable<RequestEnd["settleNative"]> {
    return async () =>
      (await params.nativeExecution?.rejected?.(requestDeliveryId)) ?? Result.ok(undefined);
  }

  function nativeEndOf(
    entry: Enqueued,
    outcome: RequestDeliveryTerminalOutcome,
  ): RequestEnd["settleNative"] {
    const { nativeExecution } = params;
    const { requestDeliveryId, requestId, sessionId, raw } = entry;
    if (entry.requestClient !== "native" || !requestDeliveryId || !nativeExecution)
      return undefined;
    if (outcome.kind !== "failed") return rejectedNativeInput(requestDeliveryId);
    return () =>
      nativeExecution.settled({ requestId, requestDeliveryId, sessionId, raw }, "failed");
  }

  /** The end of an entry that no run took, with everything that the entry had taken. */
  function endOfQueuedEntry(entry: Enqueued, outcome: RequestDeliveryTerminalOutcome): RequestEnd {
    return {
      requestId: entry.requestId,
      sessionId: entry.sessionId,
      requestDeliveryId: entry.requestDeliveryId,
      outcome,
      retained: entry.retainedRequestDeliveries,
      settleNative: nativeEndOf(entry, outcome),
    };
  }

  async function resumeQueueLifecycleAttempt(
    attempt: QueueLifecycleAttempt,
    state: SessionQueue,
  ): Promise<void> {
    if (attempt.kind === "buffered-absorption" && !attempt.controlApplied) {
      return signalBusAgentRunnerHostFailure(
        new Error("Buffered absorption publication resumed before control application"),
      );
    }
    while (attempt.pendingGroups.length > 0) {
      const group = attempt.pendingGroups[0]!;
      for (const queued of group.entries) {
        if (queued.queue !== "prompt") continue;
        await recordUnclaimedWorkflowEnd(queued, "cancelled", attempt.detail);
      }
      if (group.isOwnRequest || !group.isMissedInput) {
        await publishLifecycle({
          bus,
          headers: {
            request_id: group.requestId,
            session_id: attempt.sessionId,
            request_client: group.requestClient,
          },
          state: "cancelled",
          detail: attempt.detail,
        });
      }
      const code =
        attempt.kind === "buffered-absorption"
          ? "absorbed-into-active-control"
          : "cancelled-while-queued";
      for (const queued of group.entries) {
        const stored = await requestEnds.store(
          endOfQueuedEntry(queued, { kind: "cancelled", code }),
        );
        if (stored.isErr()) return signalBusAgentRunnerHostFailure(stored.error);
      }
      removeQueuedEntriesByReference(state.queue, group.entries);
      for (const queued of group.entries) {
        reservedQueueEntries.delete(queued);
        if (queued.identityOwner) requestMessageCache.releaseOwner(queued.identityOwner);
      }
      attempt.pendingGroups.shift();
    }
    queueLifecycleAttempts.delete(attempt.eventId);
    if (!state.running) startSessionQueueDrain(attempt.sessionId, state);
  }

  function abandonQueueLifecycleAttempt(eventId: string): void {
    const attempt = queueLifecycleAttempts.get(eventId);
    if (!attempt) return;
    for (const group of attempt.pendingGroups) {
      for (const queued of group.entries) reservedQueueEntries.delete(queued);
    }
    queueLifecycleAttempts.delete(eventId);
    const state = bySession.get(attempt.sessionId);
    if (state && !state.running) startSessionQueueDrain(attempt.sessionId, state);
  }

  function createSessionQueue(sessionId: string): SessionQueue {
    return {
      running: false,
      agent: null,
      queue: [],
      activeRequestId: null,
      activeRun: null,
      compactedToolCallIds: compactedToolCallIdsFor(sessionId),
    };
  }

  /**
   * Compaction choices outlive session eviction so pruning keeps batching by `minimumTokens`
   * instead of re-pruning every run; the least recently used sessions are forgotten past the cap.
   */
  function compactedToolCallIdsFor(sessionId: string): Set<string> {
    const existing = compactedToolCallIdsBySession.get(sessionId) ?? new Set<string>();
    compactedToolCallIdsBySession.delete(sessionId);
    compactedToolCallIdsBySession.set(sessionId, existing);
    const oldest = compactedToolCallIdsBySession.keys().next().value;
    if (compactedToolCallIdsBySession.size > COMPACTED_TOOL_CALL_SESSION_LIMIT && oldest) {
      compactedToolCallIdsBySession.delete(oldest);
    }
    return existing;
  }

  function evictIdleSession(sessionId: string | undefined): void {
    if (!sessionId || sessionControlOperations.has(sessionId)) return;
    const state = bySession.get(sessionId);
    if (!state || state.running || state.activeRun || state.agent || state.queue.length > 0) {
      return;
    }
    bySession.delete(sessionId);
  }

  /** Runs control settlement for one session in arrival order, off the shared bus handler. */
  function enqueueSessionControl(sessionId: string, operation: () => Promise<void>): void {
    const settled = settleSessionControl(sessionControlOperations.get(sessionId), operation);
    sessionControlOperations.set(sessionId, settled);
    const forget = (): void => {
      if (sessionControlOperations.get(sessionId) !== settled) return;
      sessionControlOperations.delete(sessionId);
      evictIdleSession(sessionId);
    };
    void ignoreDetachedFailure(settled).then(forget);
  }

  async function settleSessionControl(
    previous: Promise<void> | undefined,
    operation: () => Promise<void>,
  ): Promise<void> {
    // Start at once when nothing is pending so the control reaches the agent in the same tick.
    if (previous) await ignoreDetachedFailure(previous);
    const applied = await Result.tryPromise({ try: operation, catch: captureError });
    applied.match({
      ok: () => undefined,
      err: ({ cause }) => superviseAgentRunnerBackgroundFailure(cause),
    });
  }

  function startSessionQueueDrain(
    sessionId: string,
    state: SessionQueue,
    requestId?: string,
  ): void {
    const superviseDetachedDrain = <ErrorCause>(error: ErrorCause): void => {
      rethrowBusAgentRunnerPanic(error, reportFatalPanic);
      logger.error(
        "drainSessionQueue failed",
        formatBusAgentRunnerDrainFailureForLog(error, { sessionId, requestId }),
      );
    };
    if (nativeBlockedSessions.has(sessionId)) return;
    const next = nextDequeueableEntry(state);
    const operation = superviseDrain();
    void ignoreDetachedFailure(operation);
    if (!next) {
      evictIdleSession(sessionId);
      return;
    }
    const operations = sessionDrainOperations.get(sessionId) ?? new Set<Promise<void>>();
    operations.add(operation);
    sessionDrainOperations.set(sessionId, operations);
    const forget = (): void => {
      operations.delete(operation);
      if (operations.size === 0 && sessionDrainOperations.get(sessionId) === operations) {
        sessionDrainOperations.delete(sessionId);
      }
    };
    void ignoreDetachedFailure(operation).then(forget);

    async function superviseDrain(): Promise<void> {
      const drained = await Result.tryPromise({
        try: () => drainSessionQueue(sessionId, state),
        catch: captureError,
      });
      if (drained.isErr()) goOnAfterFailure(drained.error.cause);
    }

    /** The request stays accepted, and the maintenance takes it up again. The later ones need not wait for it. */
    function goOnAfterFailure<ErrorCause>(error: ErrorCause): void {
      superviseDetachedDrain(error);
      if (state.dequeued === next) releaseSession(state);
      if (!state.running) startSessionQueueDrain(sessionId, state);
    }
  }

  function releaseSession(state: SessionQueue): void {
    state.agent = null;
    state.activeRequestId = null;
    state.activeRun = null;
    state.dequeued = undefined;
    state.running = false;
  }

  type CmdRequestMessage = Extract<
    DecodedLilacMessageForTopic<"cmd.request">,
    { type: typeof lilacEventTypes.CmdRequestMessage }
  >;

  async function handleCmdRequestMessage(
    msg: CmdRequestMessage,
  ): Promise<ResultType<void, BusAgentRunnerDeliveryError>> {
    const runnerReceivedAt = Date.now();
    const requestId = msg.headers?.request_id;
    const sessionId = msg.headers?.session_id;
    const requestClient = msg.headers?.request_client ?? "unknown";
    if (requestId && requestClient === "discord") {
      recordRequestLatencyStage(requestId, "requestPublishedAt", msg.ts);
      recordRequestLatencyStage(requestId, "runnerReceivedAt", runnerReceivedAt);
    }

    if ((await runnerActivation) === "stopped") {
      return Result.err(
        new BusAgentRunnerRecoveryStopped({
          message: "Paused agent recovery stopped before delivery activation",
        }),
      );
    }
    const ending = endingIntakes.get(msg.data.requestDeliveryId);
    if (ending) return ending;
    using intake = new DisposableStack();
    intakes.add(msg.data.requestDeliveryId);
    intake.defer(() => intakes.delete(msg.data.requestDeliveryId));
    const pendingAttempt = queueLifecycleAttempts.get(msg.id);
    if (
      pendingAttempt &&
      (requestId !== pendingAttempt.controlRequestId ||
        sessionId !== pendingAttempt.sessionId ||
        requestClient !== pendingAttempt.controlRequestClient)
    ) {
      return Result.err(
        new BusAgentRunnerQueueAttemptRouteInvalid({
          message: "Redelivered queue control route conflicts with persisted delivery ownership",
        }),
      );
    }
    if (!requestId || !sessionId) {
      const missing: ("request_id" | "session_id")[] = [];
      if (!requestId) missing.push("request_id");
      if (!sessionId) missing.push("session_id");
      return Result.err(
        new BusAgentRunnerRequestHeadersInvalid({
          message: "cmd.request.message missing required request/session headers",
        }),
      );
    }

    if (requestClient === "native") {
      // Validation can move a missed steer to another turn. Redis can redeliver it after it ended.
      const ended =
        params.requestDelivery?.hasEnded(msg.data.requestDeliveryId) ?? Result.ok(false);
      if (ended.isErr()) {
        if (ended.error._tag === "RequestDeliveryNotFound") return Result.ok(undefined);
        return Result.err(
          new BusAgentRunnerIntakeFailed({
            cause: ended.error,
            message: "Could not check whether the native request already ended",
          }),
        );
      }
      if (ended.value) return Result.ok(undefined);
      const validated = validateNativeRequest({
        requestId,
        requestDeliveryId: msg.data.requestDeliveryId,
        sessionId,
        raw: preserveAgentRunnerRaw(msg),
      });
      if (validated.isErr()) {
        if (isNativeRefusal(validated.error))
          return rejectNativeDelivery(msg.data.requestDeliveryId, validated.error);
        return Result.err(
          new BusAgentRunnerIntakeFailed({
            cause: validated.error,
            message: "Native request validation could not read its store",
          }),
        );
      }
    }

    const requestDelivery = params.requestDelivery;
    const pendingRecord = pendingAttempt?.acceptedRecord;
    const acceptedDelivery =
      requestDelivery && !pendingRecord
        ? await captureBusAgentRunnerOperation("durable request delivery admission", () =>
            requestDelivery.handleDelivery(msg.data.requestDeliveryId, msg.id),
          )
        : null;
    type DurableAdmissionDecision =
      | {
          readonly disposition: "accepted";
          readonly record: AcceptedRequestDelivery<CoreAcceptedRequestWork>;
        }
      | { readonly disposition: "owned-commit" }
      | { readonly disposition: "park"; readonly error: Error };
    const acceptedDecision = acceptedDelivery?.match<DurableAdmissionDecision>({
      ok: (outcome) =>
        outcome.disposition === "commit" ? { disposition: "owned-commit" } : outcome,
      err: (error) => ({ disposition: "park", error }),
    });
    if (acceptedDecision?.disposition === "owned-commit") return Result.ok(undefined);
    if (acceptedDecision?.disposition === "park") {
      return Result.err(
        new BusAgentRunnerIntakeFailed({
          cause: acceptedDecision.error,
          message: "Durable request delivery admission is pending",
        }),
      );
    }
    const acceptedRecord = pendingRecord ?? acceptedDecision?.record ?? null;
    const clockOffset = Date.now() - performance.now();
    const reconcileAcceptedProjectionFailure = async (
      error: BusAgentRunnerDeliveryError,
    ): Promise<ResultType<void, BusAgentRunnerDeliveryError>> => {
      if (!acceptedRecord) return Result.err(error);
      const unfinishedAttempt = queueLifecycleAttempts.get(msg.id);
      if (unfinishedAttempt && BusAgentRunnerIntakeFailed.is(error)) {
        // The store admits a delivery once, so the redelivered control needs its record here.
        unfinishedAttempt.acceptedRecord = acceptedRecord;
        return Result.err(error);
      }
      const resumed = await resumeAcceptedDelivery(acceptedRecord);
      if (resumed.isErr()) {
        // The next attempt would commit the accepted record without queueing it.
        return endFailedIntake(
          msg,
          new BusAgentRunnerIntakeFailed({
            cause: resumed.error,
            message: "Accepted durable work could not enter the recovery queue",
          }),
        );
      }
      return Result.ok(undefined);
    };
    const storedMessages = acceptedRecord
      ? [...acceptedRecord.work.data.messages]
      : projectStoredMessagesV1(msg.data.messages).unwrapOr(null);
    if (storedMessages === null) {
      return Result.err(
        new BusAgentRunnerIntakeFailed({
          cause: new Error("Request messages are not durable stored messages"),
          message: "cmd.request.message durable projection failed",
        }),
      );
    }
    const materializedMessages = await materializeStoredMessagesV1({
      messages: storedMessages,
      blobStore: params.blobStore,
      identityProjection: storedMessageIdentity,
    });
    if (materializedMessages.isErr()) {
      return reconcileAcceptedProjectionFailure(
        new BusAgentRunnerIntakeFailed({
          cause: materializedMessages.error,
          message: "Durable request message materialization failed",
        }),
      );
    }
    const messages = materializedMessages.value;
    const deliveryData = acceptedRecord?.work.data ?? msg.data;

    const projectedRequest = (params.projectAuthenticatedRequest ?? projectAuthenticatedRequest)(
      msg,
    );
    if (projectedRequest.isErr()) {
      return reconcileAcceptedProjectionFailure(
        new BusAgentRunnerAuthenticationProjectionInvalid({
          cause: projectedRequest.error,
          message: "cmd.request.message authentication projection is invalid",
        }),
      );
    }
    const requestProjection = projectedRequest.value;
    if (!requestProjection) {
      if (acceptedRecord) {
        return reconcileAcceptedProjectionFailure(
          new BusAgentRunnerIntakeFailed({
            cause: new Error("Accepted request has no authenticated runtime projection"),
            message: "Accepted durable work must enter restricted recovery",
          }),
        );
      }
      return Result.ok(undefined);
    }
    const raw = preserveAgentRunnerRaw({ data: deliveryData });
    let cacheAdmitted = false;
    let identityError:
      | RequestIdentitySourceMissing
      | RequestIdentityAliasTargetOccupied
      | AuthenticatedRequestProjectionInvalid
      | undefined;
    let intakeError: BusAgentRunnerOperationFailed | undefined;
    let parkPending = false;
    const loadsFiles = Promise.withResolvers<"loads-files">();
    const taken: Promise<ResultType<void, BusAgentRunnerDeliveryError>> = (async (): Promise<
      ResultType<void, BusAgentRunnerDeliveryError>
    > => {
      const attempted = await Result.tryPromise({
        try: async (): Promise<ResultType<void, BusAgentRunnerDeliveryError>> => {
          const cachedExternal = requestMessageCache.cacheMessage(msg, requestProjection);
          if (cachedExternal.isErr()) {
            return Result.err(
              new BusAgentRunnerAuthenticationProjectionInvalid({
                cause: cachedExternal.error,
                message: "cmd.request.message cache admission is invalid",
              }),
            );
          }
          const externalProjection = cachedExternal.value;
          if (!externalProjection) return Result.ok(undefined);
          cacheAdmitted = true;
          const trustedProjection = projectDurableWorkflowRequestIdentity({
            projection: requestProjection,
            raw,
            store: params.durableWorkflowStore,
          });
          const cachedTrusted = requestMessageCache.cacheMessage(msg, trustedProjection);
          if (cachedTrusted.isErr()) {
            return Result.err(
              new BusAgentRunnerAuthenticationProjectionInvalid({
                cause: cachedTrusted.error,
                message: "cmd.request.message trusted cache admission is invalid",
              }),
            );
          }
          const authenticatedRequest = cachedTrusted.value ?? externalProjection;
          await (async () => {
            rethrowBusAgentRunnerPanic(terminalPanic);
            await params.beforeRequestIntake?.(msg);

            if (env.perf.log) {
              const lagMs = Date.now() - msg.ts;
              const shouldWarn = lagMs >= env.perf.lagWarnMs;
              const shouldSample = env.perf.sampleRate > 0 && Math.random() < env.perf.sampleRate;
              if (shouldWarn || shouldSample) {
                if (shouldWarn) {
                  logger.warn(
                    "perf.bus_lag",
                    formatBridgeLogContext({
                      stage: "cmd.request->agent_runner",
                      lagMs,
                      requestId,
                      sessionId,
                      requestClient,
                      queue: deliveryData.queue,
                    }),
                  );
                } else {
                  logger.info(
                    "perf.bus_lag",
                    formatBridgeLogContext({
                      stage: "cmd.request->agent_runner",
                      lagMs,
                      requestId,
                      sessionId,
                      requestClient,
                      queue: deliveryData.queue,
                    }),
                  );
                }
              }
            }

            logger.debug(
              "cmd.request.message received",
              formatBridgeLogContext({
                requestId,
                sessionId,
                requestClient,
                queue: deliveryData.queue,
                runPolicy: deliveryData.runPolicy ?? "normal",
                originKind: deliveryData.origin?.kind,
                modelOverride: deliveryData.modelOverride,
                messageCount: storedMessages.length,
              }),
            );

            // mtime is cached in getCoreConfig. If reload fails, keep using the last known good
            // config.
            await reloadCoreConfigIfNeeded();

            const intakeRunProfile = parseSubagentMetaFromRaw(raw).profile;
            if (intakeRunProfile === "primary" && !isJobWakeRequestRaw(raw)) {
              if (!parseRequestControlFromRaw(raw).cancel) params.jobs?.noteUserInput(sessionId);
              else if (requestClient !== "unknown") params.jobs?.holdWakes(sessionId);
            }
            const entry: Enqueued = {
              ...(acceptedRecord
                ? {
                    requestDeliveryId: acceptedRecord.requestDeliveryId,
                    acceptedWork: acceptedRecord.work,
                    promptComposedTs: acceptedRecord.createdAt,
                    clockOffset,
                  }
                : {}),
              requestId,
              sessionId,
              requestClient,
              queue: deliveryData.queue,
              runPolicy: deliveryData.runPolicy ?? "normal",
              messages,
              storedMessages,
              corePrimaryLineage: validateCorePrimaryLineageAtRunnerIntake({
                requestClient,
                sessionId,
                runProfile: intakeRunProfile,
                messages: storedMessages,
                corePrimaryLineage: deliveryData.corePrimaryLineage,
                transcriptStore: params.transcriptStore,
              }),
              modelOverride: deliveryData.modelOverride,
              raw,
              promptMessageIds: getPromptMessageIdsFromRaw(raw),
              authenticatedOrigin: authenticatedRequest?.authenticatedOrigin,
              currentTurnUserId: trustedProjection.authenticatedOrigin?.userId,
              currentTurnMessageRef: trustedProjection.authenticatedOrigin?.messageRef,
              verifiedIngress: authenticatedRequest?.verifiedIngress,
            };

            const requestControl = parseRequestControlFromRaw(entry.raw);

            let state = bySession.get(sessionId) ?? createSessionQueue(sessionId);
            bySession.set(sessionId, state);

            const logQueueTransition = (input: {
              action: string;
              queueDepthBefore: number;
              queueDepthAfter: number;
              reason?: string;
            }) => {
              logger.debug(
                "agent.queue.transition",
                formatBridgeLogContext({
                  requestId,
                  sessionId,
                  requestClient,
                  queueMode: entry.queue,
                  running: state.running,
                  queueDepthBefore: input.queueDepthBefore,
                  queueDepthAfter: input.queueDepthAfter,
                  action: input.action,
                  reason: input.reason,
                  activeRequestId: state.activeRequestId,
                  draining,
                }),
              );
            };
            const logQueuedBehindActiveRun = (queuedRequestId: string) => {
              logger.info("request queued behind active run", {
                requestId: queuedRequestId,
                activeRequestId: state.activeRequestId,
                queueDepth: state.queue.length,
              });
            };

            const enqueueWithLifecycle = async (
              queuedEntry: Enqueued,
              detail: string,
            ): Promise<ResultType<void, BusAgentRunnerOperationFailed>> => {
              state.queue.push(queuedEntry);
              const published = await captureBusAgentRunnerOperation(
                "queued lifecycle publication",
                () =>
                  publishLifecycle({
                    bus,
                    headers: {
                      request_id: queuedEntry.requestId,
                      session_id: sessionId,
                      request_client: queuedEntry.requestClient,
                    },
                    state: "queued",
                    detail,
                  }),
              );
              if (published.isErr()) {
                removeQueuedEntriesByReference(state.queue, [queuedEntry]);
                if (queuedEntry.identityOwner) {
                  requestMessageCache.releaseOwner(queuedEntry.identityOwner);
                }
                return Result.err(published.error);
              }
              return Result.ok(undefined);
            };
            const terminalizeProjectedDelivery = async (
              kind: "completed" | "cancelled" | "abandoned",
              code: string,
            ): Promise<boolean> => {
              const followUp =
                kind === "abandoned" && code !== "target-expired" && requestControl.autoFollowUp
                  ? await followUpMissedSteer(entry)
                  : "skipped";
              if (followUp === "unstored") {
                keepMissedSteer(state, entry);
                return true;
              }
              const outcome = followUpOutcome(followUp, { kind, code });
              if (!entry.requestDeliveryId || !params.requestDelivery) return true;
              const terminalized = await params.requestDelivery.terminalize({
                requestDeliveryId: entry.requestDeliveryId,
                outcome,
                transportCommitRequired: true,
              });
              if (terminalized.isErr()) {
                intakeError = new BusAgentRunnerOperationFailed({
                  cause: terminalized.error,
                  failureKind: "other",
                  displayMessage: terminalized.error.message,
                  message: "Applied request delivery could not be terminalized",
                });
                return false;
              }
              return true;
            };
            const retainProjectedDeliveryUntilRunTerminal = (
              kind: "completed" | "cancelled" | "abandoned",
              code: string,
              checkpoint:
                | { readonly kind: "canonical" }
                | { readonly kind: "prompted" }
                | {
                    readonly kind: "queued";
                    readonly inputId: AgentInputQueueId;
                  }
                | { readonly kind: "pending" } = { kind: "pending" },
              appliedEntry: Enqueued = entry,
            ): void => {
              if (checkpoint.kind === "queued") {
                state.activeRun?.queuedControlEntries.set(checkpoint.inputId, appliedEntry);
              }
              if (checkpoint.kind === "prompted" && state.activeRun) {
                state.activeRun.unreadControls = [...state.activeRun.unreadControls, appliedEntry];
              }
              if (!entry.requestDeliveryId || !params.requestDelivery || !state.activeRun) return;
              if (!state.activeRun.retainedRequestDeliveries.has(entry.requestDeliveryId)) {
                state.activeRun.retainedRequestDeliveries.set(entry.requestDeliveryId, {
                  kind,
                  code,
                });
              }
              if (checkpoint.kind === "canonical") {
                state.activeRun.checkpointedRetainedRequestDeliveryIds.add(entry.requestDeliveryId);
                return;
              }
              if (checkpoint.kind === "prompted") {
                const inputId = `prompt-${entry.requestDeliveryId}`;
                state.activeRun.retainedRequestDeliveryByInputId.set(
                  inputId,
                  entry.requestDeliveryId,
                );
                state.activeRun.checkpointWriter.deferredInputIds.add(inputId);
                return;
              }
              if (checkpoint.kind === "queued") {
                state.activeRun.retainedRequestDeliveryByInputId.set(
                  checkpoint.inputId,
                  entry.requestDeliveryId,
                );
              }
            };

            if (pendingAttempt) {
              await resumeQueueLifecycleAttempt(pendingAttempt, state);
              // The run that took any other kind of control already holds its delivery.
              if (pendingAttempt.kind === "queued-cancellation") {
                await terminalizeProjectedDelivery("completed", "control-projection-recovered");
              }
              return;
            }

            if (
              !requestControl.cancel &&
              shouldCancelRunPolicyRequest({
                runPolicy: entry.runPolicy,
                sessionId,
                states: bySession,
              })
            ) {
              await publishLifecycle({
                bus,
                headers: {
                  request_id: requestId,
                  session_id: sessionId,
                  request_client: requestClient,
                },
                state: "cancelled",
                detail:
                  entry.runPolicy === "idle_only_session"
                    ? "idle_only_session_busy"
                    : "idle_only_global_busy",
              });
              logQueueTransition({
                action: "drop",
                queueDepthBefore: state.queue.length,
                queueDepthAfter: state.queue.length,
                reason:
                  entry.runPolicy === "idle_only_session"
                    ? "idle_only_session_busy"
                    : "idle_only_global_busy",
              });
              await terminalizeProjectedDelivery("cancelled", "idle-run-policy-drop");
              return;
            }

            if (draining) {
              // Accepted durable work stays non-terminal so the next start recovers it.
              logger.debug(
                "leaving request message for recovery while draining",
                formatBridgeLogContext({
                  requestId,
                  sessionId,
                  queue: deliveryData.queue,
                }),
              );
              logQueueTransition({
                action: "drop",
                queueDepthBefore: state.queue.length,
                queueDepthAfter: state.queue.length,
                reason: "draining",
              });
              return;
            }

            const dropCancelNoTarget = async (reason: string) => {
              const target = pendingCancellationPeer(entry, state);
              if (target.isErr()) {
                intakeError = target.error;
                return;
              }
              if (target.value) return;
              logger.debug(
                "dropping cancel request with no target",
                formatBridgeLogContext({
                  requestId,
                  sessionId,
                  queue: entry.queue,
                  activeRequestId: state.activeRequestId,
                  reason,
                }),
              );
              logQueueTransition({
                action: "drop",
                queueDepthBefore: state.queue.length,
                queueDepthAfter: state.queue.length,
                reason,
              });
              await terminalizeProjectedDelivery("abandoned", "control-target-absent");
            };

            const routeToIdleSession = async (): Promise<void> => {
              if (requestControl.requiresActive && entry.queue !== "prompt") {
                logger.debug(
                  "dropping request message (requires active run)",
                  formatBridgeLogContext({
                    requestId,
                    sessionId,
                    queue: entry.queue,
                  }),
                );
                logQueueTransition({
                  action: "drop",
                  queueDepthBefore: state.queue.length,
                  queueDepthAfter: state.queue.length,
                  reason: "requires_active_without_run",
                });
                await terminalizeProjectedDelivery("abandoned", "active-run-required");
                return;
              }

              const queueDepthBefore = state.queue.length;
              const owner = requestMessageCache.acquireOwner(requestId);
              if (owner.isErr()) {
                identityError = owner.error;
                return;
              }
              entry.identityOwner = owner.value;
              state.queue.push(entry);
              logQueueTransition({
                action: "enqueue",
                queueDepthBefore,
                queueDepthAfter: state.queue.length,
                reason: "start_when_idle",
              });
              startSessionQueueDrain(sessionId, state, requestId);
            };
            const routeBehindOtherRequest = async (): Promise<void> => {
              // Prevent stale surface controls (e.g. Cancel button) from enqueueing behind
              // an unrelated active request.
              if (requestControl.cancel) {
                const cancelled = await cancelMissedInputs(
                  {
                    eventId: msg.id,
                    controlRequestId: requestId,
                    controlRequestClient: requestClient,
                  },
                  sessionId,
                  state,
                );
                if (cancelled) {
                  await terminalizeProjectedDelivery("completed", "queued-cancel-applied");
                  return;
                }
              }
              if (requestControl.requiresActive || requestControl.cancel) {
                logger.debug(
                  "dropping request message (requires active request id)",
                  formatBridgeLogContext({
                    requestId,
                    sessionId,
                    activeRequestId: state.activeRequestId,
                    queue: entry.queue,
                  }),
                );
                logQueueTransition({
                  action: "drop",
                  queueDepthBefore: state.queue.length,
                  queueDepthAfter: state.queue.length,
                  reason: "requires_active_different_request_id",
                });
                await terminalizeProjectedDelivery("abandoned", "active-request-mismatch");
                return;
              }

              const queueDepthBefore = state.queue.length;
              const owner = requestMessageCache.acquireOwner(requestId);
              if (owner.isErr()) {
                identityError = owner.error;
                return;
              }
              entry.identityOwner = owner.value;
              const enqueued = await enqueueWithLifecycle(entry, "queued behind active request");
              if (enqueued.isErr()) {
                intakeError = enqueued.error;
                return;
              }

              logQueuedBehindActiveRun(requestId);
              logQueueTransition({
                action: "enqueue",
                queueDepthBefore,
                queueDepthAfter: state.queue.length,
                reason: "queued_behind_active",
              });
            };
            const routeAfterTargetEnded = async (): Promise<void> => {
              // The next start recovers it.
              if (draining) return;
              // The ended run may have evicted this session's state while the control loaded.
              state = bySession.get(sessionId) ?? createSessionQueue(sessionId);
              bySession.set(sessionId, state);
              if (state.running) return routeBehindOtherRequest();
              return routeToIdleSession();
            };
            /** The input came before the cancel of its request. */
            const endCancelledInput = () =>
              terminalizeProjectedDelivery("cancelled", "cancelled-while-queued");
            const dropControlForEndedRun = async (): Promise<void> => {
              logQueueTransition({
                action: "drop",
                queueDepthBefore: state.queue.length,
                queueDepthAfter: state.queue.length,
                reason: "target_run_ended",
              });
              if (await terminalizeProjectedDelivery("abandoned", "control-target-absent")) return;
              if (intakeError) signalBusAgentRunnerHostFailure(intakeError);
            };
            const controlTargetFor = (
              runningAgent: AiSdkPiAgent<ToolSet>,
            ): RunningAgentControlTarget => {
              const targetRun = state.activeRun;
              return {
                isCurrent: () => state.activeRun === targetRun && state.agent === runningAgent,
                acceptsInput: () => targetRun?.acceptsInput === true,
                canApply: isScheduledControl(entry)
                  ? () =>
                      !skipScheduledWake(
                        entry,
                        runnerStartedAt,
                        Date.now(),
                        params.answers,
                      ).unwrapOr(true)
                  : undefined,
                dropEnded: dropControlForEndedRun,
              };
            };

            if (isTargetedInput(entry)) {
              const skipped = skipScheduledWake(entry, runnerStartedAt, Date.now(), params.answers);
              if (skipped.isErr()) {
                intakeError = skipped.error;
                return;
              }
              if (skipped.value) {
                const { kind, code } = expiredWakeOutcome(entry);
                await terminalizeProjectedDelivery(kind, code);
                return;
              }
            }
            const expired = controlTargetExpired(state, entry);
            if (expired.isErr()) {
              intakeError = expired.error;
              return;
            }
            if (expired.value) {
              const recorded = rememberExpiredChildInput(entry);
              if (recorded.isErr()) {
                intakeError = recorded.error;
                return;
              }
              await terminalizeProjectedDelivery("abandoned", "target-expired");
              return;
            }
            const stopsDequeued =
              requestControl.cancel &&
              state.dequeued &&
              isEndedBy({ requestId, control: requestControl }, state.dequeued, state.queue);
            if (stopsDequeued && !state.activeRun) {
              // The request owns this session while its files load, before an agent exists.
              state.queue.push(entry);
              return;
            }
            if (requestControl.cancel && !requestControl.cancelQueued && !stopsDequeued) {
              const recovering = state.queue.find(
                (queued) =>
                  queued.resumed &&
                  queued.queue === "prompt" &&
                  !reservedQueueEntries.has(queued) &&
                  isEndedBy({ requestId, control: requestControl }, queued, state.queue),
              );
              if (recovering) {
                state.queue.push(entry);
                recovering.postponed = undefined;
                if (!state.running) startSessionQueueDrain(sessionId, state, requestId);
                return;
              }
            }
            if (requestControl.cancel && requestControl.cancelQueued) {
              const matchedEntries: Enqueued[] = [];

              for (const queued of state.queue) {
                if (
                  !reservedQueueEntries.has(queued) &&
                  isEndedBy({ requestId, control: requestControl }, queued, state.queue)
                ) {
                  matchedEntries.push(queued);
                }
              }

              if (matchedEntries.length > 0 && !stopsDequeued) {
                const isMissedInput = (queued: Enqueued) =>
                  missedDiscordInput(queued, state.queue) !== null;
                for (const queued of matchedEntries) reservedQueueEntries.add(queued);
                const attempt: QueueLifecycleAttempt = {
                  eventId: msg.id,
                  controlRequestId: requestId,
                  controlRequestClient: requestClient,
                  sessionId,
                  kind: "queued-cancellation",
                  detail: "cancelled while queued",
                  pendingGroups: groupQueueCancellationEntries(matchedEntries, isMissedInput),
                  controlApplied: true,
                };
                queueLifecycleAttempts.set(msg.id, attempt);
                await resumeQueueLifecycleAttempt(attempt, state);

                logger.debug("queued request cancelled", {
                  requestId,
                  sessionId,
                  cancelledRequestIds: [
                    ...new Set(matchedEntries.map((queued) => queued.requestId)),
                  ],
                  queueDepth: state.queue.length,
                });
                logQueueTransition({
                  action: "cancel_queued",
                  queueDepthBefore: state.queue.length + matchedEntries.length,
                  queueDepthAfter: state.queue.length,
                  reason: "cancel_queued",
                });

                await terminalizeProjectedDelivery("completed", "queued-cancel-applied");
                return;
              }

              const activeRun = state.activeRun;
              if (!stopsDequeued || !activeRun) {
                await dropCancelNoTarget("request not queued or active");
                return;
              }

              retainProjectedDeliveryUntilRunTerminal("completed", "active-cancel-applied");
              stopActiveRun(activeRun, state.agent);
              await cancelMissedInputs(
                {
                  eventId: msg.id,
                  controlRequestId: activeRun.requestId,
                  controlRequestClient: requestClient,
                },
                sessionId,
                state,
              );
              const target = requestControl.targetMessageId;
              logQueueTransition({
                action: "apply_to_active",
                queueDepthBefore: state.queue.length,
                queueDepthAfter: state.queue.length,
                reason:
                  target && isRequestOfMessage(activeRun.raw, target)
                    ? "cancel_active_by_message_id"
                    : "cancel_active_by_request_id",
              });
              return;
            }

            if (!state.running) {
              if (requestControl.cancel) {
                await dropCancelNoTarget("request not active");
                return;
              }

              await routeToIdleSession();
            } else {
              if (
                state.activeRequestId === requestId &&
                requestControl.cancel &&
                state.activeRun?.started === false &&
                state.activeRun?.cancel
              ) {
                state.activeRun.cancel();
                logQueueTransition({
                  action: "apply_to_active",
                  queueDepthBefore: state.queue.length,
                  queueDepthAfter: state.queue.length,
                  reason: "cancel_active_before_agent_start",
                });
                retainProjectedDeliveryUntilRunTerminal("completed", "active-cancel-applied");
                return;
              }

              if (
                state.activeRequestId === requestId &&
                !requestControl.cancel &&
                state.activeRun?.runProfile === "primary"
              ) {
                const activeRun = state.activeRun;
                const incomingOverride =
                  entry.modelOverride ?? parseRequestModelOverrideFromRaw(entry.raw) ?? undefined;
                let incompatible =
                  activeRun.resolvedModelSpec === null &&
                  incomingOverride !== undefined &&
                  incomingOverride !== activeRun.modelOverride;
                if (
                  incomingOverride !== undefined &&
                  activeRun.resolvedModelSpec !== null &&
                  activeRun.resolvedProviderFamily !== null
                ) {
                  const activeSpec = activeRun.resolvedModelSpec;
                  const activeFamily = activeRun.resolvedProviderFamily;
                  const requestedPlan = resolveAgentRunModelResult({
                    cfg,
                    runProfile: "primary",
                    requestModelOverride: incomingOverride,
                  });
                  incompatible = requestedPlan.match({
                    ok: (plan) =>
                      shouldQueueIncompatibleActiveRuntimeModel({
                        activeSpec,
                        activeReasoning: activeRun.resolvedReasoning,
                        activeFamily,
                        requested: plan.head,
                      }),
                    err: () => true,
                  });
                }
                if (incompatible) {
                  const aliasRequestId = deriveModelChangingRequestId(entry);
                  const aliased = requestMessageCache.createAliasOwner({
                    sourceRequestId: requestId,
                    aliasRequestId,
                    requestClient,
                    sessionId,
                  });
                  if (aliased.isErr()) {
                    identityError = aliased.error;
                    return;
                  }
                  const alias = aliased.value;
                  const aliasProjection = alias.projection;
                  const queuedEntry: Enqueued = {
                    ...entry,
                    requestId: aliasProjection.requestId,
                    sessionId: aliasProjection.sessionId,
                    requestClient: aliasProjection.requestClient,
                    queue: "prompt",
                    authenticatedOrigin: aliasProjection.authenticatedOrigin,
                    verifiedIngress: aliasProjection.verifiedIngress,
                    identityOwner: {
                      requestId: alias.requestId,
                      ownerId: alias.ownerId,
                    },
                  };
                  const persistAliasProjection = () => {
                    if (!acceptedRecord || !params.requestDelivery) return undefined;
                    const projectedWork = {
                      ...acceptedRecord.work,
                      requestId: aliasProjection.requestId,
                      sessionId: aliasProjection.sessionId,
                      requestClient: aliasProjection.requestClient,
                      headers: {
                        ...acceptedRecord.work.headers,
                        request_id: aliasProjection.requestId,
                        session_id: aliasProjection.sessionId,
                        request_client: aliasProjection.requestClient,
                      },
                      data: {
                        ...acceptedRecord.work.data,
                        queue: "prompt" as const,
                      },
                    } satisfies CoreAcceptedRequestWork;
                    const replaced = params.requestDelivery.replaceAcceptedWork({
                      requestDeliveryId: acceptedRecord.requestDeliveryId,
                      requestId: projectedWork.requestId,
                      work: projectedWork,
                    });
                    if (replaced.isErr()) return replaced.error;
                    queuedEntry.acceptedWork = projectedWork;
                    return undefined;
                  };
                  const replaceError = persistAliasProjection();
                  if (replaceError) {
                    requestMessageCache.releaseOwner({
                      requestId: alias.requestId,
                      ownerId: alias.ownerId,
                    });
                    intakeError = new BusAgentRunnerOperationFailed({
                      cause: replaceError,
                      failureKind: "other",
                      displayMessage: replaceError.message,
                      message: "Incompatible-model queue projection could not be persisted",
                    });
                    return;
                  }
                  const queueDepthBefore = state.queue.length;
                  const enqueued = await enqueueWithLifecycle(
                    queuedEntry,
                    "queued for incompatible model or reasoning selection",
                  );
                  if (enqueued.isErr()) {
                    intakeError = enqueued.error;
                    return;
                  }
                  logQueueTransition({
                    action: "enqueue",
                    queueDepthBefore,
                    queueDepthAfter: state.queue.length,
                    reason: "incompatible_active_model",
                  });
                  logQueuedBehindActiveRun(queuedEntry.requestId);
                  return;
                }
              }

              // A later live steer must join an older reminder still waiting for setup.
              if (
                state.activeRequestId === requestId &&
                state.activeRun?.started === false &&
                state.dequeued &&
                !requestControl.cancel &&
                entry.queue !== "prompt" &&
                !parseCustomCommandFromRaw(state.dequeued.raw) &&
                ((isScheduledControl(entry) && state.activeRun.queuedControlEntries.size === 0) ||
                  pendingStartupInputs(state.dequeued, state.queue, reservedQueueEntries).length >
                    0)
              ) {
                const owner = requestMessageCache.acquireOwner(requestId);
                if (owner.isErr()) {
                  identityError = owner.error;
                  return;
                }
                entry.identityOwner = owner.value;
                state.queue.push(entry);
                return;
              }

              if (state.activeRequestId && state.activeRequestId === requestId && state.agent) {
                const runningAgent = state.agent;
                const queueDepthBefore = state.queue.length;
                const shouldAbsorbBufferedPrompts =
                  (entry.queue === "steer" || entry.queue === "interrupt") &&
                  !isCancelControlEntry(entry) &&
                  !isJobWakeRequestRaw(entry.raw);

                const bufferedPrompts = shouldAbsorbBufferedPrompts
                  ? collectBufferedPromptEntriesForActiveRequest({
                      queue: state.queue,
                      activeRequestId: requestId,
                    }).filter((queued) => !reservedQueueEntries.has(queued))
                  : [];

                const mergedEntry =
                  bufferedPrompts.length > 0
                    ? ({
                        ...entry,
                        messages: [
                          ...bufferedPrompts.flatMap((queuedPrompt) => queuedPrompt.messages),
                          ...entry.messages,
                        ],
                        storedMessages: [
                          ...bufferedPrompts.flatMap((queuedPrompt) => queuedPrompt.storedMessages),
                          ...entry.storedMessages,
                        ],
                        corePrimaryLineage: degradeCorePrimaryLineageForMutation(
                          "queued-buffer-absorbed-into-steering",
                          runningAgent.state.messages.length,
                        ),
                        absorbedMessageRefs: bufferedPrompts.flatMap(
                          ({ raw }) => parseDiscordInputRefFromRaw(raw) ?? [],
                        ),
                      } satisfies Enqueued)
                    : entry;
                const waitsForFiles =
                  !requestControl.cancel &&
                  (state.activeRun?.loadingInput !== undefined ||
                    hasFiles(mergedEntry.storedMessages));
                if (acceptedRecord && waitsForFiles) loadsFiles.resolve("loads-files");

                if (bufferedPrompts.length > 0) {
                  const absorbMode: "steer" | "interrupt" =
                    entry.queue === "interrupt" ? "interrupt" : "steer";
                  for (const bufferedPrompt of bufferedPrompts) {
                    reservedQueueEntries.add(bufferedPrompt);
                  }
                  const attempt: QueueLifecycleAttempt = {
                    eventId: msg.id,
                    controlRequestId: requestId,
                    controlRequestClient: requestClient,
                    sessionId,
                    kind: "buffered-absorption",
                    detail:
                      absorbMode === "interrupt"
                        ? "cancelled: absorbed into active interrupt"
                        : "cancelled: absorbed into active steer",
                    pendingGroups: groupQueueCancellationEntries(bufferedPrompts, () => false),
                    controlApplied: false,
                  };
                  queueLifecycleAttempts.set(msg.id, attempt);
                  const releaseBufferedPrompts = () => {
                    for (const bufferedPrompt of bufferedPrompts) {
                      reservedQueueEntries.delete(bufferedPrompt);
                    }
                    queueLifecycleAttempts.delete(msg.id);
                  };
                  const applied = await captureBusAgentRunnerOperation(
                    "buffered prompt control application",
                    () =>
                      applyToRunningAgent(
                        runningAgent,
                        mergedEntry,
                        cancelledByRequestId,
                        state.activeRun,
                        (checkpoint) =>
                          retainProjectedDeliveryUntilRunTerminal(
                            "completed",
                            "active-input-applied",
                            checkpoint,
                            { ...mergedEntry, corePrimaryLineage: entry.corePrimaryLineage },
                          ),
                        (operation) => enqueueSessionControl(sessionId, operation),
                        controlTargetFor(runningAgent),
                      ),
                  );
                  if (applied.isErr()) {
                    releaseBufferedPrompts();
                    signalBusAgentRunnerHostFailure(applied.error);
                  }
                  if (applied.value === "target-ended") {
                    releaseBufferedPrompts();
                    await routeAfterTargetEnded();
                    return;
                  }
                  if (applied.value === "cancelled") {
                    releaseBufferedPrompts();
                    await endCancelledInput();
                    return;
                  }
                  attempt.controlApplied = true;
                  await resumeQueueLifecycleAttempt(attempt, state);
                } else {
                  const applied = await applyToRunningAgent(
                    runningAgent,
                    mergedEntry,
                    cancelledByRequestId,
                    state.activeRun,
                    (checkpoint) =>
                      retainProjectedDeliveryUntilRunTerminal(
                        "completed",
                        "active-input-applied",
                        checkpoint,
                      ),
                    (operation) => enqueueSessionControl(sessionId, operation),
                    controlTargetFor(runningAgent),
                  );
                  if (applied === "target-ended") {
                    await routeAfterTargetEnded();
                    return;
                  }
                  if (applied === "cancelled") {
                    await endCancelledInput();
                    return;
                  }
                  if (requestControl.cancel) {
                    await cancelMissedInputs(
                      {
                        eventId: msg.id,
                        controlRequestId: requestId,
                        controlRequestClient: requestClient,
                      },
                      sessionId,
                      state,
                    );
                  }
                }

                logQueueTransition({
                  action: "apply_to_active",
                  queueDepthBefore,
                  queueDepthAfter: state.queue.length,
                  reason:
                    bufferedPrompts.length > 0
                      ? `same_request_id_absorbed_${bufferedPrompts.length}`
                      : "same_request_id",
                });
              } else {
                await routeBehindOtherRequest();
              }
            }
          })();
          if (intakeError) {
            parkPending = true;
            return Result.err(
              new BusAgentRunnerIntakeFailed({
                cause: intakeError,
                message: "cmd.request.message intake failed",
              }),
            );
          }
          if (identityError) {
            return Result.err(
              new BusAgentRunnerAuthenticationProjectionInvalid({
                cause: identityError,
                message: "cmd.request.message identity ownership is invalid",
              }),
            );
          }
          return Result.ok(undefined);
        },
        catch: (cause) => ({ cause }),
      });
      if (attempted.isErr()) {
        const { cause } = attempted.error;
        rethrowBusAgentRunnerPanic(cause);
        parkPending = true;
        return Result.err(
          new BusAgentRunnerIntakeFailed({ cause, message: "cmd.request.message intake failed" }),
        );
      }
      return attempted.value;
    })().finally(() => {
      if (!parkPending) abandonQueueLifecycleAttempt(msg.id);
      if (cacheAdmitted) {
        requestMessageCache.finishDelivery({
          requestId,
          eventId: msg.id,
          disposition: parkPending ? "park" : "release",
        });
      }
    });
    const finishIntake = async (): Promise<ResultType<void, BusAgentRunnerDeliveryError>> => {
      const settled = await taken;
      if (settled.isErr()) return reconcileAcceptedProjectionFailure(settled.error);
      return Result.ok(undefined);
    };
    const finished = finishIntake();
    if ((await Promise.race([finished, loadsFiles.promise])) !== "loads-files") return finished;
    // Otherwise the maintenance takes the delivery up again.
    const hold = intake.move();
    void superviseDetachedOperation(
      finishLateIntake(
        msg,
        finished.finally(() => hold.dispose()),
      ),
    );
    return Result.ok(undefined);
  }

  /** The handler serves all sessions, so it does not wait for the files of an accepted input. */
  async function finishLateIntake(
    msg: CmdRequestMessage,
    first: Promise<ResultType<void, BusAgentRunnerDeliveryError>>,
  ): Promise<void> {
    let attempt = () => first;
    const settled = await retryTemporary(
      new RetryBudget(),
      () => attempt(),
      (error) => {
        attempt = () => handleCmdRequestMessage(msg);
        return BusAgentRunnerIntakeFailed.is(error) ? 0 : null;
      },
    );
    const failure = settled.match({ ok: () => null, err: (error) => error });
    if (BusAgentRunnerIntakeFailed.is(failure)) await endFailedIntake(msg, failure);
  }

  let stopStartedSubscription: (() => Promise<void>) | null = null;
  let subscriptionStart: Promise<void> | null = null;
  const superviseAgentRunnerBackgroundFailure = <Cause>(cause: Cause): void => {
    rethrowBusAgentRunnerPanic(cause, reportFatalPanic);
    const error = projectBusAgentRunnerError(cause, "agent runner background operation failed");
    logger.error("agent runner background operation failed", {
      error: error.message,
    });
  };
  const ignoreDetachedFailure = async (operation: Promise<unknown>): Promise<void> => {
    await Result.tryPromise({ try: () => operation, catch: () => undefined });
  };
  const superviseDetachedOperation = async (operation: Promise<unknown>): Promise<void> => {
    const settled = await Result.tryPromise({ try: () => operation, catch: captureError });
    settled.match({
      ok: () => undefined,
      err: ({ cause }) => superviseAgentRunnerBackgroundFailure(cause),
    });
  };
  const isRunnerAdmissionStop = (error: EventDeliveryStopped): boolean =>
    runnerAdmissionStopped && error.reason === "requested";
  const startSubscription = (): Promise<void> => {
    if (subscriptionStart) return subscriptionStart;
    subscriptionStart = (async () => {
      const startedSubscription = await bus.subscribeTopic(
        "cmd.request",
        {
          mode: "work",
          subscriptionId,
          consumerId: consumerId(subscriptionId),
          startFrom: "beginning",
          batch: { maxWaitMs: 1000 },
        },
        async (msg, ctx) => {
          switch (msg.type) {
            case lilacEventTypes.CmdRequestMessage: {
              const handled = await handleCmdRequestMessage(msg);
              const failure = handled.match({ ok: () => null, err: (error) => error });
              const lastAttempt =
                ctx.mode !== "tail" && ctx.attempt === EVENT_DEAD_LETTER_MAX_ATTEMPTS;
              const settled =
                lastAttempt && BusAgentRunnerIntakeFailed.is(failure)
                  ? await endFailedIntake(msg, failure)
                  : handled;
              evictIdleSession(msg.headers?.session_id);
              return settled;
            }
          }
        },
        busAgentRunnerDeliveryDisposition,
      );
      const sub = unwrapOrSignalHostFailure(startedSubscription);
      const subscriptionDone = sub.done.then((done) => {
        if (done.isErr()) {
          const error = done.error;
          if (!(error instanceof EventDeliveryStopped && isRunnerAdmissionStop(error))) {
            signalBusAgentRunnerHostFailure(error);
          }
        }
      });
      const supervisedSubscriptionDone = superviseSubscriptionDone();
      void ignoreDetachedFailure(supervisedSubscriptionDone);

      async function superviseSubscriptionDone(): Promise<void> {
        const completed = await Result.tryPromise({
          try: () => subscriptionDone,
          catch: captureError,
        });
        if (completed.isErr()) {
          superviseAgentRunnerBackgroundFailure(completed.error.cause);
          // No request would reach this process any more.
          reportFatalPanic(
            new Panic({
              message: "The request subscription of the agent runner has ended",
              cause: completed.error.cause,
            }),
          );
        }
      }
      stopStartedSubscription = async () => {
        const stopped = await sub.stop();
        unwrapOrSignalHostFailure(stopped);
        const done = await sub.done;
        if (done.isErr()) {
          const error = done.error;
          if (!(error instanceof EventDeliveryStopped && isRunnerAdmissionStop(error))) {
            signalBusAgentRunnerHostFailure(error);
          }
        }
      };
    })();
    return subscriptionStart;
  };

  let subscriptionStop: Promise<void> | null = null;
  const stopSubscription = (): Promise<void> => {
    subscriptionStop ??= (async () => {
      await stopStartedSubscription?.();
    })();
    return subscriptionStop;
  };

  function stopStorageRetries(): void {
    draining = true;
    requestEnds.stopRepeating();
    storageRetries.cancel();
  }

  async function beginDrain(opts?: { deadlineMs?: number }) {
    stopStorageRetries();
    const deadlineMs = Math.max(1, opts?.deadlineMs ?? 3_000);
    const deadlineAtMs = Date.now() + deadlineMs;
    const abortGraceMs = Math.min(SHUTDOWN_ABORT_GRACE_MS, Math.floor(deadlineMs / 4));
    // Stopping the subscription waits for in-flight bus handlers, so it shares the drain deadline.
    const subscriptionStopped = stopSubscription();
    void ignoreDetachedFailure(subscriptionStopped);
    const pending = () => [subscriptionStopped, ...allSessionDrainOperations()];
    if (await settlesBefore(pending(), deadlineAtMs - abortGraceMs))
      return await subscriptionStopped;

    breakOffRuns();
    if (await settlesBefore(pending(), deadlineAtMs)) await subscriptionStopped;
  }

  function breakOffRuns(): void {
    for (const state of bySession.values()) {
      if (!state.running || !state.activeRun) continue;
      shutdownAbortRequestIds.add(state.activeRun.requestId);
      state.agent?.abort(new RunSuspended());
      state.activeRun.notifyWaiters();
    }
  }

  function nextDequeueableEntry(state: SessionQueue): Enqueued | undefined {
    if (state.running || draining) return undefined;
    const next = nextQueuedEntry(state.queue);
    if (!next || reservedQueueEntries.has(next)) return undefined;
    return next;
  }

  /** Tries the entry again later. Nothing else might wake its session by then. */
  function postpone(state: SessionQueue, entry: Enqueued): void {
    postponeEntry(entry, () => {
      if (!draining && !stopped && !state.running) startSessionQueueDrain(entry.sessionId, state);
    });
  }

  /**
   * Each gets its own identity owner now, while the run's owner still keeps the request's cache
   * entry live.
   */
  function takeUnconsumedControls(state: SessionQueue): Enqueued[] {
    const run = state.activeRun;
    if (!run) return [];
    // The map keeps arrival order across steers and follow-ups.
    return [...run.unreadControls, ...run.queuedControlEntries.values()].map((entry) => {
      const owner = requestMessageCache.acquireOwner(entry.requestId).match({
        ok: (identityOwner) => identityOwner,
        err: () => null,
      });
      return { ...entry, ...(owner ? { identityOwner: owner } : {}) };
    });
  }

  /**
   * Their deliveries leave the run's retained set, so each stays accepted until its input ends.
   */
  function requeueUnconsumedControls(state: SessionQueue, controls: readonly Enqueued[]): void {
    const run = state.activeRun;
    if (!run || controls.length === 0) return;
    for (const entry of controls) {
      if (!entry.requestDeliveryId) continue;
      run.retainedRequestDeliveries.delete(entry.requestDeliveryId);
      run.checkpointedRetainedRequestDeliveryIds.delete(entry.requestDeliveryId);
      logger.info("requeueing a control the ended run did not consume", {
        requestId: entry.requestId,
        sessionId: entry.sessionId,
        requestDeliveryId: entry.requestDeliveryId,
      });
    }
    state.queue.unshift(...controls);
  }

  /** Only the lost checkpoint held the input of these controls, so the run has to take them again. */
  async function requeueControlsOfLostCheckpoint(
    owner: Enqueued,
    state: SessionQueue,
    retainedByCheckpoint: readonly AgentRunnerRetainedRequestDelivery[],
  ): Promise<void> {
    const kept = [...(owner.retainedRequestDeliveries ?? [])];
    const keptIds = new Set(kept.map(({ requestDeliveryId }) => requestDeliveryId));
    const requeuedIds = new Set<string>();
    for (const retained of retainedByCheckpoint) {
      if (keptIds.has(retained.requestDeliveryId)) continue;
      if (retained.outcome.kind !== "completed") {
        kept.push(retained);
        continue;
      }
      const requeued = await requeueAcceptedControl(retained.requestDeliveryId);
      requeued.match({
        ok: () => {
          requeuedIds.add(retained.requestDeliveryId);
        },
        err: (error) => {
          logger.error(
            "could not requeue a control of a lost checkpoint",
            formatBridgeTaggedErrorForLog(error, {
              requestId: owner.requestId,
              sessionId: owner.sessionId,
              requestDeliveryId: retained.requestDeliveryId,
            }),
          );
        },
      });
    }
    owner.retainedRequestDeliveries = kept;
    const requeued = state.queue.filter(
      ({ requestDeliveryId }) => requestDeliveryId && requeuedIds.has(requestDeliveryId),
    );
    removeQueuedEntriesByReference(state.queue, requeued);
    state.queue.unshift(...requeued);
  }

  async function requeueAcceptedControl(
    requestDeliveryId: string,
  ): Promise<ResultType<void, Error>> {
    const loaded = params.requestDelivery?.loadAccepted(requestDeliveryId);
    if (!loaded) return Result.ok(undefined);
    if (loaded.isErr()) return Result.err(loaded.error);
    const record = loaded.value;
    if (!record) return Result.ok(undefined);
    const materialized = await materializeStoredMessagesV1({
      messages: record.work.data.messages,
      blobStore: params.blobStore,
      identityProjection: storedMessageIdentity,
    });
    const unusable = materialized.match({
      ok: () => null,
      err: (error) => (isTemporaryMaterializationFailure(error) ? null : error),
    });
    if (unusable) {
      return endFailedIntake(
        acceptedRequestMessage(record),
        new BusAgentRunnerIntakeFailed({
          cause: unusable,
          message: "Accepted control messages could not be loaded",
        }),
      );
    }
    return resumeAcceptedDelivery(record);
  }

  function followUpMissedSteer(entry: Enqueued): Promise<MissedSteerOutcome> {
    return continueMissedSteer(
      {
        store: params.durableWorkflowStore,
        dispatcher: params.workflowSubagentDispatcher,
        config: cfg,
        logger,
      },
      entry,
    );
  }

  /** Its delivery stays accepted, so a restart tries it again too. */
  function keepMissedSteer(state: SessionQueue, entry: Enqueued): void {
    state.queue.push(entry);
    postpone(state, entry);
  }

  function followUpOutcome<Kind extends string>(
    followUp: Exclude<MissedSteerOutcome, "unstored">,
    fallback: { readonly kind: Kind; readonly code: string },
  ): { readonly kind: Kind | "completed" | "abandoned"; readonly code: string } {
    switch (followUp) {
      case "started":
        return { kind: "completed", code: "continued-as-follow-up" };
      case "failed":
        return { kind: "abandoned", code: "follow-up-failed" };
      case "skipped":
        return fallback;
    }
  }

  async function abandonUnconsumedControls(
    state: SessionQueue,
    controls: readonly Enqueued[],
  ): Promise<void> {
    const run = state.activeRun;
    for (const entry of controls) {
      const { requestDeliveryId } = entry;
      if (!requestDeliveryId || !run?.retainedRequestDeliveries.has(requestDeliveryId)) {
        releaseControlOwners([entry]);
        continue;
      }
      const followUp = await followUpMissedSteer(entry);
      if (followUp === "unstored") {
        run.retainedRequestDeliveries.delete(requestDeliveryId);
        run.checkpointedRetainedRequestDeliveryIds.delete(requestDeliveryId);
        keepMissedSteer(state, entry);
        continue;
      }
      run.retainedRequestDeliveries.set(
        requestDeliveryId,
        followUpOutcome(followUp, { kind: "abandoned", code: "control-unconsumed" }),
      );
      releaseControlOwners([entry]);
    }
  }

  function endUnconsumedControls(
    state: SessionQueue,
    controls: readonly Enqueued[],
    outcome: RequestDeliveryTerminalOutcome,
  ): void {
    for (const entry of controls) {
      const { requestDeliveryId } = entry;
      if (!requestDeliveryId) continue;
      if (outcome.code === "target-expired") {
        const recorded = rememberExpiredChildInput(entry);
        if (recorded.isErr()) {
          state.activeRun?.retainedRequestDeliveries.delete(requestDeliveryId);
          state.activeRun?.checkpointedRetainedRequestDeliveryIds.delete(requestDeliveryId);
          continue;
        }
      }
      state.activeRun?.retainedRequestDeliveries.set(requestDeliveryId, outcome);
    }
    releaseControlOwners(controls);
  }

  function failUnreadJoinedDeliveries(
    state: SessionQueue,
    kind: RequestDeliveryTerminalOutcome["kind"],
  ): void {
    const run = state.activeRun;
    if (!run || kind === "completed") return;
    for (const requestDeliveryId of run.unreadJoinedDeliveryIds)
      run.retainedRequestDeliveries.set(requestDeliveryId, {
        kind,
        code: "coalesced-into-active-run",
      });
  }

  function releaseControlOwners(controls: Iterable<Enqueued>): void {
    for (const control of controls) {
      if (control.identityOwner) requestMessageCache.releaseOwner(control.identityOwner);
    }
  }

  function stopActiveRun(
    run: NonNullable<SessionQueue["activeRun"]>,
    agent: SessionQueue["agent"],
  ): void {
    if (!run.started || !agent) return run.cancel();
    run.flushOutput();
    cancelRunningAgent(agent, run.requestId, cancelledByRequestId, run, (operation) =>
      enqueueSessionControl(run.sessionId, operation),
    );
  }

  /** Resolves to false when no input of the request waits for another one. */
  async function cancelMissedInputs(
    control: Pick<QueueLifecycleAttempt, "eventId" | "controlRequestId" | "controlRequestClient">,
    sessionId: string,
    state: SessionQueue,
  ): Promise<boolean> {
    const missed = state.queue.filter(
      (entry) =>
        entry.requestId === control.controlRequestId &&
        !reservedQueueEntries.has(entry) &&
        (missedDiscordInput(entry, state.queue) !== null ||
          (state.activeRequestId === control.controlRequestId && isTargetedInput(entry))),
    );
    if (missed.length === 0) return false;
    for (const entry of missed) reservedQueueEntries.add(entry);
    const attempt: QueueLifecycleAttempt = {
      ...control,
      sessionId,
      kind: "missed-input-cancellation",
      detail: "cancelled while queued",
      pendingGroups: groupQueueCancellationEntries(missed, () => true),
      controlApplied: true,
    };
    queueLifecycleAttempts.set(control.eventId, attempt);
    await resumeQueueLifecycleAttempt(attempt, state);
    return true;
  }

  /** The input stays queued until it is handed over, so that a cancel can still end it. */
  async function handOverMissedInput(
    state: SessionQueue,
    entry: Enqueued,
    missed: MissedDiscordInput,
  ): Promise<void> {
    state.running = true;
    const outcome = await settleMissedInput(state, entry, missed);
    const waits = state.queue.includes(entry) && !reservedQueueEntries.has(entry);
    if (waits && outcome !== "deferred") {
      const end =
        outcome === "expired"
          ? expiredWakeOutcome(entry)
          : { kind: "abandoned" as const, code: "target-ended" };
      await requestEnds.end(endOfQueuedEntry(entry, end));
      removeQueuedEntriesByReference(state.queue, [entry]);
      releaseControlOwners([entry]);
    }
    if (waits && outcome === "deferred" && !draining) postpone(state, entry);
    state.running = false;
    startSessionQueueDrain(entry.sessionId, state);
  }

  /** Resolves to false when no recovered cancel applies to the input. */
  async function cancelRecoveredMissedInput(
    state: SessionQueue,
    entry: Enqueued,
  ): Promise<boolean> {
    const recovered = takeRecoveredCancel(entry, state.queue, reservedQueueEntries);
    if (!recovered) return false;
    const { cancel, cancelledInput } = recovered;
    for (const input of new Set([entry, ...cancelledInput])) {
      await requestEnds.end(
        endOfQueuedEntry(input, { kind: "cancelled", code: "cancelled-while-queued" }),
      );
    }
    await requestEnds.end(
      endOfQueuedEntry(cancel, { kind: "completed", code: "queued-cancel-applied" }),
    );
    removeQueuedEntriesByReference(state.queue, [entry]);
    releaseControlOwners(new Set([entry, cancel, ...cancelledInput]));
    return true;
  }

  async function settleMissedInput(
    state: SessionQueue,
    entry: Enqueued,
    { endedRequestId, messageRef }: MissedDiscordInput,
  ): Promise<DiscordMissedInputOutcome | "expired"> {
    if (await cancelRecoveredMissedInput(state, entry)) return "settled";
    const { requestDeliveryId } = entry;
    const isWaiting = () => state.queue.includes(entry) && !reservedQueueEntries.has(entry);
    if (requestDeliveryId && isJobWakeRequestRaw(entry.raw)) {
      const skipped = skipScheduledWake(entry, runnerStartedAt, Date.now(), params.answers);
      if (skipped.isErr()) return "deferred";
      if (skipped.value) return "expired";
      const [userId = null] = getParticipantUserIdsFromRaw(entry.raw);
      const resubmitted = await captureBusAgentRunnerOperation(
        "missed scheduled run resubmission",
        () =>
          params.resubmitMissedScheduledRun?.({
            requestDeliveryId,
            endedRequestId,
            sessionId: entry.sessionId,
            origins: [{ messageId: messageRef?.messageId ?? null, userId }],
            scheduledWake: scheduledWakeFrom(entry.raw),
            promptText: entry.storedMessages
              .flatMap(({ content }) => (typeof content === "string" ? [content] : []))
              .join("\n\n"),
            isWaiting,
          }),
      );
      resubmitted.tapError((error) =>
        logger.error(
          "missed scheduled run could not be sent again",
          formatBridgeTaggedErrorForLog(error, {
            requestId: entry.requestId,
            sessionId: entry.sessionId,
            requestDeliveryId,
          }),
        ),
      );
      return resubmitted.unwrapOr(undefined) ?? "deferred";
    }
    if (!requestDeliveryId || !messageRef) {
      logger.error("dropping an input that no message or delivery identifies", {
        requestId: entry.requestId,
        sessionId: entry.sessionId,
        requestDeliveryId,
      });
      return "settled";
    }
    const waitingRequests = state.queue.filter(
      (queued) =>
        queued.requestClient === "discord" &&
        queued.queue === "prompt" &&
        missedDiscordInput(queued, state.queue) === null,
    );
    const containing = waitingRequests.find(({ storedMessages }) =>
      discordInputMessageIds(storedMessages).has(messageRef.messageId),
    );
    const containedIds = discordInputMessageIds(containing?.storedMessages ?? []);
    const containsAbsorbed = (entry.absorbedMessageRefs ?? []).every(({ messageId }) =>
      containedIds.has(messageId),
    );
    if (containing && containsAbsorbed) return "settled";
    const resubmitted = await captureBusAgentRunnerOperation("missed input resubmission", () =>
      params.resubmitMissedInput?.({
        requestDeliveryId,
        endedRequestId,
        messageRef,
        queue: entry.queue,
        modelOverride:
          entry.modelOverride ?? parseRequestModelOverrideFromRaw(entry.raw) ?? undefined,
        openRequestId: (containing ?? waitingRequests[0])?.requestId,
        absorbedMessageRefs: entry.absorbedMessageRefs,
        isWaiting,
      }),
    );
    if (resubmitted.isErr()) {
      logger.error(
        "missed input could not be sent again",
        formatBridgeTaggedErrorForLog(resubmitted.error, {
          requestId: entry.requestId,
          sessionId: entry.sessionId,
          requestDeliveryId,
        }),
      );
    }
    return resubmitted.unwrapOr(undefined) ?? "deferred";
  }

  function isTargetedInput(entry: Enqueued): boolean {
    return entry.queue !== "prompt" && !entry.journalHandle && !isCancelControlEntry(entry);
  }

  function controlTargetExpired(
    state: SessionQueue,
    entry: Enqueued,
  ): ResultType<boolean, BusAgentRunnerOperationFailed> {
    if (!isTargetedInput(entry) || handsOffSchedule(entry)) return Result.ok(false);
    if (state.dequeued?.requestId === entry.requestId)
      return Result.ok(state.dequeued.expired === true);
    if (
      state.queue.some(
        (queued) => queued.requestId === entry.requestId && queued.queue === "prompt",
      )
    )
      return Result.ok(false);
    // The target's terminal record may already have aged out.
    if (
      entry.promptComposedTs !== undefined &&
      interactiveExpired(entry.promptComposedTs, Date.now()) &&
      !isJobWakeRequestRaw(entry.raw) &&
      !parseWorkflowRequestHintFromRaw(entry.raw)
    )
      return Result.ok(true);
    const expired = params.requestDelivery?.hasRequestOutcome?.(
      entry.requestId,
      "interactive-expired",
    );
    if (!expired) return Result.ok(false);
    return expired.mapError(
      (cause) =>
        new BusAgentRunnerOperationFailed({
          cause,
          failureKind: "other",
          displayMessage: cause.message,
          message: "Could not check the target of a control",
        }),
    );
  }

  /** A Discord reminder has its own delivery window and can still be sent to the channel. */
  function handsOffSchedule(entry: Enqueued): boolean {
    return entry.requestClient === "discord" && isScheduledControl(entry);
  }

  async function expireQueuedControls(state: SessionQueue, target: Enqueued): Promise<void> {
    const expired = state.queue.filter(
      (entry) =>
        !reservedQueueEntries.has(entry) &&
        entry.requestId === target.requestId &&
        !handsOffSchedule(entry) &&
        isTargetedInput(entry),
    );
    removeQueuedEntriesByReference(state.queue, expired);
    releaseControlOwners(expired);
    for (const entry of expired) {
      const skipped = skipScheduledWake(entry, runnerStartedAt, Date.now(), params.answers);
      if (skipped.isErr()) continue;
      if (skipped.value) {
        await requestEnds.end(endOfQueuedEntry(entry, expiredWakeOutcome(entry)));
        continue;
      }
      const recorded = rememberExpiredChildInput(entry);
      if (recorded.isErr()) continue;
      await requestEnds.end(endOfQueuedEntry(entry, { kind: "abandoned", code: "target-expired" }));
    }
  }

  /** A lost read reply can leave the older prompt in Redis while the runner takes its cancel. */
  function pendingCancellationPeer(
    entry: Enqueued,
    state: SessionQueue,
  ): ResultType<
    | PreparedRequestDelivery<CorePreparedRequestEnvelope>
    | AcceptedRequestDelivery<CoreAcceptedRequestWork>
    | null,
    BusAgentRunnerOperationFailed
  > {
    if (!entry.requestDeliveryId || !params.requestDelivery?.unfinishedPeers)
      return Result.ok(null);
    const incoming = parseRequestControlFromRaw(entry.raw);
    const peers = params.requestDelivery.unfinishedPeers(
      entry.requestDeliveryId,
      incoming.cancel ? "before" : "after",
    );
    if (peers.isErr()) {
      return Result.err(
        new BusAgentRunnerOperationFailed({
          cause: peers.error,
          failureKind: "other",
          displayMessage: peers.error.message,
          message: "Could not check pending request cancellation",
        }),
      );
    }
    const candidates = peers.value.flatMap((peer) => {
      if (peer.state === "terminal") return [];
      const message = peer.state === "accepted" ? peer.work : peer.envelope;
      if (message.headers.session_id !== entry.sessionId) return [];
      return [{ peer, queue: message.data.queue, raw: preserveAgentRunnerRaw(message) }];
    });
    const inputs = [...state.queue, ...candidates];
    for (const { peer, raw } of candidates) {
      if (holdsRequestDelivery(peer.requestDeliveryId)) continue;
      const other = parseRequestControlFromRaw(raw);
      if (incoming.cancel === other.cancel) continue;
      const control = incoming.cancel ? incoming : other;
      if (!control.cancelQueued && (incoming.cancel ? peer.state === "prepared" : !entry.resumed))
        continue;
      const target = incoming.cancel ? { requestId: peer.requestId, raw } : entry;
      if (isEndedBy({ requestId: entry.requestId, control }, target, inputs))
        return Result.ok(peer);
    }
    return Result.ok(null);
  }

  async function drainSessionQueue(sessionId: string, state: SessionQueue) {
    rethrowBusAgentRunnerPanic(terminalPanic);
    const queueDepthBefore = state.queue.length;
    const next = nextDequeueableEntry(state);
    if (!next) return;
    const targetExpired = controlTargetExpired(state, next);
    if (targetExpired.isErr()) return postpone(state, next);
    if (targetExpired.value) {
      state.running = true;
      await expireQueuedControls(state, next);
      state.running = false;
      return startSessionQueueDrain(sessionId, state);
    }
    const missed = missedDiscordInput(next, state.queue);
    if (missed) return handOverMissedInput(state, next, missed);
    removeQueuedEntriesByReference(state.queue, [next]);
    // Claim the session before the first await so a concurrent admission cannot start a second run.
    state.running = true;
    state.dequeued = next;
    state.activeRequestId = next.requestId;
    const releaseDequeuedSession = (): void => {
      state.running = false;
      state.dequeued = undefined;
      state.activeRequestId = null;
    };
    const keepForNextStart = (): void => {
      state.queue.unshift(next);
      releaseDequeuedSession();
    };
    const tryAgainLater = (cause: Error): void => {
      logger.warn(
        "accepted request waits for another attempt",
        formatBridgeTaggedErrorForLog(cause, {
          requestId: next.requestId,
          sessionId,
          requestDeliveryId: next.requestDeliveryId,
        }),
      );
      keepForNextStart();
      if (!draining) postpone(state, next);
    };
    const failDequeuedEntry = async (cause: Error): Promise<void> => {
      // What a stop closes can be the reason.
      if (draining || isTemporaryMaterializationFailure(cause)) return tryAgainLater(cause);
      if (!(await failUnmaterializableEntry(next, cause))) return tryAgainLater(cause);
      releaseDequeuedSession();
      startSessionQueueDrain(sessionId, state);
    };
    const endInvalidNativeEntry = async (cause: Error): Promise<void> => {
      if (!isNativeRefusal(cause)) return tryAgainLater(cause);
      await requestEnds.end(endOfQueuedEntry(next, NATIVE_REJECTION));
      releaseDequeuedSession();
      releaseControlOwners([next]);
      startSessionQueueDrain(sessionId, state);
    };
    const pending = pendingCancellationPeer(next, state);
    if (pending.isErr()) return tryAgainLater(pending.error);
    if (isCancelControlEntry(next)) {
      // Leave the cancel accepted for the target to take when its original delivery is reclaimed.
      if (pending.value) releaseControlOwners([next]);
      else await dropRecoveredCancel(next);
      releaseDequeuedSession();
      startSessionQueueDrain(sessionId, state);
      return;
    }
    if (pending.value) {
      if (pending.value.state === "prepared" || intakes.has(pending.value.requestDeliveryId)) {
        keepForNextStart();
        postpone(state, next);
        return;
      }
      const resumed = await resumeAcceptedDelivery(pending.value);
      if (resumed.isErr()) return tryAgainLater(resumed.error);
    }
    if (next.queue !== "prompt" && parseRequestControlFromRaw(next.raw).autoFollowUp) {
      // A restart queues a steer, and the run that it is for would have taken it.
      const followUp = await followUpMissedSteer(next);
      if (followUp === "unstored")
        return tryAgainLater(new Error("The follow-up of a missed message could not be stored"));
      await requestEnds.end(
        endOfQueuedEntry(
          next,
          followUpOutcome(followUp, { kind: "abandoned", code: "control-target-absent" }),
        ),
      );
      releaseControlOwners([next]);
      releaseDequeuedSession();
      startSessionQueueDrain(sessionId, state);
      return;
    }
    let nativeInputAt: number | undefined;
    if (next.requestClient === "native") {
      const validated = validateQueuedNativeRequest(next);
      if (validated.isErr()) return endInvalidNativeEntry(validated.error);
      nativeInputAt = validated.value.createdAt;
      next.restoredSafetyMode =
        next.restoredSafetyMode === "restricted" ? "restricted" : validated.value.safetyMode;
      next.nativeHistoryProviderState = validated.value.historyProviderState;
      next.nativeResolvedModelRequest = validated.value.resolvedModelRequest;
    }
    const workflowHint = parseWorkflowRequestHintFromRaw(next.raw);
    const interactivePrompt = Boolean(
      next.requestDeliveryId &&
      next.queue === "prompt" &&
      !workflowHint &&
      !isHeartbeatSessionId(sessionId) &&
      !isJobWakeRequestRaw(next.raw) &&
      parseSubagentMetaFromRaw(next.raw).profile === "primary",
    );
    const canRestoreQuestions = interactivePrompt && next.requestClient === "discord";
    const ownsQuestion = (call: QuestionCall) =>
      !next.requestDeliveryId || call.requestDeliveryId === next.requestDeliveryId;
    const savedQuestions =
      canRestoreQuestions && next.resumed && params.questions
        ? params.questions.listDeferred(next.requestId)
        : Result.ok([]);
    if (savedQuestions.isErr()) return tryAgainLater(savedQuestions.error);
    const restoredQuestions = savedQuestions.value.filter(
      (call) => ownsQuestion(call) && !next.questionResultIds?.includes(call.questionCallId),
    );
    noteQuestionProgress(next, restoredQuestions);
    // A text reply can be checkpointed while the run still has a deferred question open.
    const interactive =
      interactivePrompt && (!next.recovery?.finishedReply || restoredQuestions.length > 0);
    let restoringQuestionWait = restoredQuestions.some((call) => call.state === "pending");
    const inputAt = interactive
      ? (nativeInputAt ?? originalInputTime(next))
      : next.promptComposedTs;
    const staleInput = (): boolean => {
      const at = next.lastProgressAt ?? inputAt;
      return (
        interactive &&
        !restoringQuestionWait &&
        at !== undefined &&
        interactiveExpired(at, Date.now())
      );
    };
    // A stop or expiry can arrive during a blob read. Keep the cancel queued until output opens.
    const hasPendingCancel = () =>
      takeRecoveredCancel(next, [...state.queue], reservedQueueEntries) !== null;
    function recoverEndedRead<E>(error: E) {
      return staleInput() || hasPendingCancel() ? Result.ok([]) : Result.err(error);
    }
    const mcpImages = new McpImageCheckpointRegistry();
    let recoveredQueuedControlStoredMessages: StoredMessageV1[] = [];
    let unreadControls: readonly Enqueued[] = [];
    const admittedDiscordMessageIds = new Set<string>();

    if (next.recovery && next.storedRecoveryCheckpoint) {
      const retainedByCheckpoint = next.retainedRequestDeliveries ?? [];
      const checkpointRead = await materializeMcpImageCheckpoint({
        imageRegistry: mcpImages,
        mcpImages: next.recoveryMcpImages,
        messages: next.storedRecoveryCheckpoint,
        blobStore: params.blobStore,
        identityProjection: storedMessageIdentity,
      });
      const materialized = checkpointRead.tryRecover(recoverEndedRead);
      if (materialized.isErr()) {
        const { error } = materialized;
        if (isTemporaryMaterializationFailure(error)) return tryAgainLater(error);
        if (next.recovery.anthropicThinkingRepaired) return failDequeuedEntry(error);
        const previous = await materializePreviousRunCheckpoint({
          imageRegistry: mcpImages,
          entry: next,
          identityProjection: storedMessageIdentity,
        });
        if (previous.kind === "unread") return tryAgainLater(previous.error);
        if (previous.kind === "restored") {
          installPreviousRunCheckpoint({
            entry: next,
            recovery: next.recovery,
            checkpoint: previous.checkpoint,
            messages: previous.messages,
            handle: previous.handle,
          });
        } else {
          fallBackRunCheckpointToAcceptedWork({ entry: next, error });
        }
        await requeueControlsOfLostCheckpoint(next, state, retainedByCheckpoint);
      } else {
        next.recovery.checkpointMessages = materialized.value;
      }
    }
    if (next.recovery?.anthropicThinkingRepaired) {
      next.storedMessages = projectAssistantTextHistory(next.storedMessages);
      next.messages = projectAssistantTextHistory(next.messages);
    }
    const repairedHistory = next.recovery
      ? null
      : repairLoadedHistory({
          messages: next.storedMessages,
          corePrimaryLineage: next.corePrimaryLineage,
          transcriptStore: params.transcriptStore,
          logger,
          requestId: next.requestId,
          sessionId,
        });
    if (repairedHistory) {
      next.storedMessages = repairedHistory.messages;
      next.messages = [];
      next.corePrimaryLineage = repairedHistory.corePrimaryLineage;
    }
    if (next.messages.length === 0 && next.storedMessages.length > 0 && !staleInput()) {
      const inputRead = await materializeStoredMessagesV1({
        messages: next.storedMessages,
        blobStore: params.blobStore,
        identityProjection: storedMessageIdentity,
      });
      const materialized = inputRead.tryRecover(recoverEndedRead);
      if (materialized.isErr()) return failDequeuedEntry(materialized.error);
      next.messages = materialized.value;
    }
    if (next.requestClient === "native") {
      const validated = validateQueuedNativeRequest(next);
      if (validated.isErr()) return endInvalidNativeEntry(validated.error);
    }
    if (draining) {
      // beginDrain's abort pass cannot reach a run that has no activeRun yet; keep the work
      // queued and accepted so the next start recovers it instead of starting the model now.
      return keepForNextStart();
    }
    let runSafetyMode: SessionSafetyMode | undefined;
    const recoveredReply = next.recovery?.finishedReply;
    if ((isHeartbeatSessionId(sessionId) || isJobWakeRequestRaw(next.raw)) && !hasPendingCancel()) {
      const skipped = skipScheduledWake(next, runnerStartedAt, Date.now(), params.answers);
      if (skipped.isErr()) return tryAgainLater(skipped.error);
      if (skipped.value) {
        await requestEnds.end(
          endOfQueuedEntry(next, { kind: "cancelled", code: "schedule-expired" }),
        );
        releaseDequeuedSession();
        releaseControlOwners([next]);
        startSessionQueueDrain(sessionId, state);
        return;
      }
    }
    // Another attempt does not find what this one takes from the queue, so nothing below may postpone the request.
    const openedNativeOutput = Result.try({
      try: () =>
        params.createNativeOutput?.({
          getSafetyMode: () => runSafetyMode,
          requestId: next.requestId,
          sessionId: next.sessionId,
          requestClient: next.requestClient,
          raw: next.raw,
          recovering: next.recovery !== undefined,
          recoveryOutputFrontier: next.recovery?.nativeOutputFrontier,
          recoveredTexts: next.recovery && recoveredTexts(next.recovery),
          workflowRunId: workflowHint?.runId,
          prompt: userInputText(next.messages),
        }),
      catch: captureError,
    });
    if (openedNativeOutput.isErr()) {
      const { cause } = openedNativeOutput.error;
      rethrowBusAgentRunnerPanic(cause);
      return tryAgainLater(
        new BusAgentRunnerIntakeFailed({ cause, message: "Native output could not be started" }),
      );
    }
    const nativeOutput = openedNativeOutput.value;
    const recoveredCancel = takeRecoveredCancel(next, state.queue, reservedQueueEntries);
    if (recoveredCancel) retainRecoveredCancel(next, recoveredCancel);
    else retainCancelledInputs(next, state);
    const queuedAt = next.lastProgressAt ?? inputAt;
    if (!recoveredCancel && staleInput()) next.expired = true;
    if (next.recovery && !recoveredCancel && !next.expired) {
      const mergedControls = mergeQueuedControlsForRecovery(
        next,
        state.queue,
        reservedQueueEntries,
      );
      recoveredQueuedControlStoredMessages = [...mergedControls.storedMessages];
      next.storedMessages = [...next.storedMessages, ...mergedControls.storedMessages];
      const retained = new Map(
        next.retainedRequestDeliveries?.map(
          ({ requestDeliveryId, outcome }) => [requestDeliveryId, outcome] as const,
        ),
      );
      const checkpointOrigin = latestDiscordInput(next.recovery.checkpointMessages);
      if (checkpointOrigin) admittedDiscordMessageIds.add(checkpointOrigin);
      for (const entry of [...mergedControls.reapplied, ...mergedControls.repeated]) {
        const ref = entry.currentTurnMessageRef;
        if (ref?.platform === "discord" && ref.channelId === sessionId)
          admittedDiscordMessageIds.add(ref.messageId);
        if (entry.requestDeliveryId && !retained.has(entry.requestDeliveryId)) {
          retained.set(entry.requestDeliveryId, {
            kind: "completed",
            code: "active-control-projection-recovered",
          });
        }
        for (const nested of entry.retainedRequestDeliveries ?? []) {
          retained.set(nested.requestDeliveryId, nested.outcome);
        }
      }
      next.retainedRequestDeliveries = [...retained].map(([requestDeliveryId, outcome]) => ({
        requestDeliveryId,
        outcome,
      }));
      releaseControlOwners(mergedControls.discarded);
      unreadControls = mergedControls.reapplied.map(
        ({ identityOwner: _released, ...entry }) => entry,
      );
    }

    logger.debug("agent.queue.transition", {
      requestId: next.requestId,
      sessionId,
      requestClient: next.requestClient,
      queueMode: next.queue,
      running: state.running,
      queueDepthBefore,
      queueDepthAfter: state.queue.length,
      action: "dequeue",
      reason: "drain_session_queue",
      activeRequestId: state.activeRequestId,
      draining,
    });

    const runStartedAt = Date.now();

    const subagentMeta = parseSubagentMetaFromRaw(next.raw);
    const runProfile = subagentMeta.profile;
    const isHeartbeatRun = runProfile === "primary" && isHeartbeatSessionId(next.sessionId);
    /** The latest stored row of such a session has all of its history, and no surface can rebuild it. */
    const ownsSessionHistory = runProfile !== "primary" || isHeartbeatRun;
    if (next.recovery && runProfile === "primary" && next.requestClient === "discord") {
      // A heartbeat run replaces its context message on restart, which is part of its input.
      next.corePrimaryLineage = isHeartbeatSessionId(sessionId)
        ? degradeCorePrimaryLineageForMutation("restart-recovery-checkpoint")
        : recoverCorePrimaryLineage({
            lineage: next.corePrimaryLineage,
            checkpoint: next.storedRecoveryCheckpoint ?? [],
          });
    }
    const recoveredInputEnd = next.recovery
      ? corePrimaryLineageInputEnd(next.corePrimaryLineage)
      : undefined;
    let workflowDispatchEpoch = workflowHint?.dispatchEpoch;
    let workflowPolicy: WorkflowRequestPolicy | null = null;
    let workflowRequestClaimed = false;
    let workflowClaimTimer: ReturnType<typeof setInterval> | null = null;
    let preserveWorkflowClaim = false;
    let controlCapability: string | null = null;
    let trustedFallbackSurface: TrustedSubagentDelegationRegistration["fallbackSurface"] | null =
      null;
    let subagentConversation: SubagentConversation | undefined;
    const subagents = cfg.agent.subagents;

    const routerSessionMode = parseRouterSessionModeFromRaw(next.raw);

    let activeAgent: AiSdkPiAgent<ToolSet> | null = null;
    const getActiveAgent = (): AiSdkPiAgent<ToolSet> | null => activeAgent;
    let claudeCodeRun: MaterializedClaudeCodeRun | null = null;
    let coreNamedClaudeRuntime: CoreNamedClaudeRuntime | null = null;
    let corePrimaryClaudeRuntime: CorePrimaryClaudeRuntime | null = null;
    let retireProviderForRetry: () => Promise<void> = async () => {};
    const getClaudeCodeRun = (): MaterializedClaudeCodeRun | null => claudeCodeRun;
    const getCoreNamedClaudeRuntime = (): CoreNamedClaudeRuntime | null => coreNamedClaudeRuntime;
    const getCorePrimaryClaudeRuntime = (): CorePrimaryClaudeRuntime | null =>
      corePrimaryClaudeRuntime;
    let activeRunOperation: Promise<unknown> | null = null;
    let customCommandAbortController: AbortController | null = null;
    let activeCustomCommandTool: {
      toolCallId: string;
      display: string;
    } | null = null;
    let rejectPreAgentCancellation: ((error: PreAgentRunCancelledError) => void) | null = null;
    const preAgentCancellationPromise = new Promise<never>((_, reject) => {
      rejectPreAgentCancellation = reject;
    });
    void captureBusAgentRunnerOperation(
      "pre-agent cancellation observation",
      () => preAgentCancellationPromise,
    );
    let unsubscribe = () => {};
    let unsubscribeCompaction = () => {};
    const level1ToolsetReleases = new Set<BuiltLevel1Toolset["release"]>();
    let level1ToolsetsClosed = false;
    const releaseLevel1Toolset = async (release: BuiltLevel1Toolset["release"]): Promise<void> => {
      const released = await captureBusAgentRunnerOperation(
        "Level 1 toolset release",
        release,
        reportFatalPanic,
      );
      const failure = released.match<Error | null>({
        ok: (result) => result.match({ ok: () => null, err: (error) => error }),
        err: (error) => error,
      });
      if (failure) {
        logger.warn(
          "failed to release Level 1 toolset",
          formatBridgeTaggedErrorForLog(failure, {
            requestId: next.requestId,
            sessionId: next.sessionId,
          }),
        );
      }
    };
    const retainLevel1Toolset = async (
      result: Awaited<ReturnType<CoreToolPluginManager["buildLevel1ToolsetResult"]>>,
    ): Promise<Awaited<ReturnType<CoreToolPluginManager["buildLevel1ToolsetResult"]>>> => {
      const release = result.match({ ok: (toolset) => toolset.release, err: () => null });
      if (!release) return result;
      if (level1ToolsetsClosed) {
        await releaseLevel1Toolset(release);
        return result;
      }
      level1ToolsetReleases.add(release);
      return result;
    };

    const headers: {
      request_id: string;
      session_id: string;
      request_client: AdapterPlatform;
      request_delivery_id?: string;
      workflow_dispatch_epoch?: string;
      router_session_mode?: "mention" | "active";
    } = {
      request_id: next.requestId,
      session_id: next.sessionId,
      request_client: next.requestClient,
      ...(next.requestDeliveryId ? { request_delivery_id: next.requestDeliveryId } : {}),
      ...(workflowDispatchEpoch ? { workflow_dispatch_epoch: workflowDispatchEpoch } : {}),
      ...(routerSessionMode ? { router_session_mode: routerSessionMode } : {}),
    };
    const reportOutputPublisherError = (label: string, cause: AgentOutputPublishFailed): void => {
      logger.error(
        `failed to publish ${label}`,
        formatBridgeTaggedErrorForLog(cause, {
          requestId: headers.request_id,
          sessionId: headers.session_id,
        }),
      );
    };
    let nativeStep = 0;
    let nativeHasText = Boolean(recoveredReply || next.recovery?.partialText);
    const nativeStepId = (): string => `${next.requestId}:step:${nativeStep}`;
    const outputPublisher = createAgentOutputPublisher({
      bus,
      headers,
      onError: reportOutputPublisherError,
      reportFatalPanic,
    });
    const nativeToolSteps = new Map<string, { stepId: string; ended: boolean }>();
    const publishNativeToolActivity = (
      toolCallId: string,
      status: "start" | "update" | "end",
      label: string,
      ok?: boolean,
      outcome?: NativeToolActivityResult & { durationMs?: number },
    ): void => {
      const prior = nativeToolSteps.get(toolCallId);
      // The workflow bridge can replay child progress after the parent tool has ended.
      if (status === "update" && prior?.ended) return;
      const stepId = prior?.stepId ?? nativeStepId();
      nativeToolSteps.set(toolCallId, { stepId, ended: status === "end" });
      const terminalState = ok === false ? "failed" : "complete";
      nativeOutput?.activity({
        activityId: toolCallId,
        stepId,
        kind: "tool",
        state: status === "end" ? terminalState : "start",
        label,
        ...outcome,
      });
    };
    const publishNonAgentToolStatus = async ({
      output,
      ...update
    }: Parameters<typeof outputPublisher.publishToolCall>[0] & {
      output?: string;
    }): Promise<void> => {
      publishNativeToolActivity(
        update.toolCallId,
        update.status,
        update.display,
        update.ok,
        output ? { output } : undefined,
      );
      await outputPublisher.publishToolCall(update);
    };
    const publishAuxiliaryOutput = async (
      operation: string,
      publish: () => Promise<void>,
    ): Promise<void> => {
      const published = await captureBusAgentRunnerOperation(operation, publish);
      published.match({
        ok: () => undefined,
        err: (error) => {
          logger.error(
            operation,
            formatBridgeTaggedErrorForLog(error, {
              requestId: headers.request_id,
              sessionId: headers.session_id,
            }),
          );
        },
      });
    };
    /** A missing store read or write can leave the result uncertain. Keep the request accepted in that case. */
    let resultUnstored = false;
    /** Only a summary hides which messages it has. */
    const coveredMessages = ([first]: readonly StoredMessageV1[]) => {
      if (first === undefined || !isCompactionSummaryMessage(first)) return {};
      const read = state.activeRun ? readDiscordMessageIds(state.activeRun) : [];
      return { promptMessageIds: joinPromptMessageIds(next.promptMessageIds, read) };
    };
    const saveTranscript = (
      store: NonNullable<typeof params.transcriptStore>,
      transcript: Parameters<typeof store.saveRequestTranscript>[0],
    ) =>
      retryTemporary(
        storageRetries.fork(),
        async () =>
          store.saveRequestTranscript({ ...transcript, ...coveredMessages(transcript.messages) }),
        (error) => (TranscriptStoreSqliteDriverFailure.is(error) ? 0 : null),
      );
    let auxiliaryOutputTail = Promise.resolve();
    const publishCurrentLifecycle = async (input: {
      state: RequestLifecycleState;
      detail?: string;
      output?: string;
      usage?: WorkflowUsage;
    }): Promise<void> => {
      if (input.state === "resolved" || input.state === "failed" || input.state === "cancelled") {
        await auxiliaryOutputTail;
        await outputPublisher.drain();
      }
      if (
        !workflowRequestClaimed &&
        (input.state === "resolved" || input.state === "failed" || input.state === "cancelled")
      )
        await recordUnclaimedWorkflowEnd(next, input.state, input.detail);
      if (
        workflowPolicy &&
        workflowRequestClaimed &&
        workflowDispatchEpoch &&
        (input.state === "resolved" || input.state === "failed" || input.state === "cancelled")
      ) {
        const receipt = {
          requestId: next.requestId,
          runId: workflowPolicy.runId,
          operationId: workflowPolicy.operationId,
          dispatchEpoch: workflowDispatchEpoch,
          ownerId: workflowRunnerOwnerId,
          state: input.state,
          detail: input.detail,
          output: input.output,
          usage: input.usage,
        };
        const recorded = await retryTemporary(
          storageRetries.fork(),
          () =>
            captureBusAgentRunnerOperation("workflow terminal receipt persistence", () =>
              params.durableWorkflowStore?.recordWorkflowRequestTerminal({
                ...receipt,
                now: Date.now(),
              }),
            ),
          () => 0,
        );
        const receiptError = recorded.match({ ok: () => null, err: (error) => error });
        if (receiptError && input.state !== "cancelled") {
          resultUnstored = true;
          return signalBusAgentRunnerHostFailure(receiptError);
        }
        // The engine leaves a cancelled request without a receipt to a person.
        if (!receiptError && recorded.unwrapOr(false) !== true) {
          return signalBusAgentRunnerHostFailure(
            new Error("Workflow terminal receipt persistence lost its fenced dispatch claim"),
          );
        }
      }
      const publish = () => publishLifecycle({ bus, headers, ...input });
      if (input.state !== "resolved" && input.state !== "failed" && input.state !== "cancelled")
        return publish();
      const published = await captureBusAgentRunnerOperation(
        "terminal lifecycle publication",
        publish,
      );
      const publishError = published.match({ ok: () => null, err: (error) => error });
      if (!publishError) return;
      // The final text does not depend on it.
      logger.error(
        "failed to publish the end of a request",
        formatBridgeTaggedErrorForLog(publishError, {
          requestId: headers.request_id,
          sessionId: headers.session_id,
        }),
      );
    };
    const reportAgentActivityError = (cause: unknown): void => {
      const error = projectBusAgentRunnerError(cause, "Agent activity publish failed");
      logger.debug("agent activity publish failed", {
        requestId: next.requestId,
        sessionId: next.sessionId,
        error: error.message,
      });
    };
    const publishAgentActivity = createAgentOutputActivityPublisher({
      publish: async (source) => {
        await outputPublisher.publishActivity({ source });
      },
      onError: reportAgentActivityError,
    });
    const disruptions = runDisruptions(next, params.answers);
    const deferredQuestions = () => {
      const calls = params.questions
        ? adaptToolResultToHost(params.questions.listDeferred(next.requestId)).filter(ownsQuestion)
        : [];
      if (state.activeRun) noteQuestionProgress(state.activeRun, calls);
      return calls;
    };
    const pastProgressDeadline = (): boolean => {
      const at = state.activeRun?.lastProgressAt ?? queuedAt;
      return interactive && at !== undefined && interactiveExpired(at, Date.now());
    };
    const interactiveHasExpired = (): boolean => {
      if (
        !interactive ||
        restoringQuestionWait ||
        cancelledByRequestId.has(next.requestId) ||
        recoveredCancel
      )
        return false;
      // A user may have answered while a different operation held the runner.
      if (!next.expired && pastProgressDeadline()) {
        deferredQuestions();
        if (pastProgressDeadline()) next.expired = true;
      }
      return next.expired === true;
    };
    let awaitingFirstResponse = !hasWakeOutput(next);
    let wakeExpired = false;
    let mergedWakeExpired = false;
    const scheduled = isHeartbeatSessionId(sessionId) || isJobWakeRequestRaw(next.raw);
    const skipsWake = (entry: Enqueued): boolean => {
      const skipped = skipScheduledWake(entry, runnerStartedAt, Date.now(), params.answers);
      if (skipped.isErr()) {
        resultUnstored = true;
        return signalBusAgentRunnerHostFailure(skipped.error);
      }
      return skipped.value;
    };
    const requireCurrentInput = (): void => {
      if (interactiveHasExpired())
        signalBusAgentRunnerHostFailure(new Error(INTERRUPTED_TURN_TEXT));
      if (
        scheduled &&
        awaitingFirstResponse &&
        !recoveredCancel &&
        !cancelledByRequestId.has(next.requestId) &&
        skipsWake(next)
      ) {
        wakeExpired = true;
        signalBusAgentRunnerHostFailure(new Error("The scheduled wake expired before delivery"));
      }
      if (
        state.activeRun?.unreadControls.some(
          (entry) => isScheduledControl(entry) && skipsWake(entry),
        )
      ) {
        // Preparation may have combined this text with other input. Recover the accepted
        // deliveries separately instead of sending the expired batch or dropping its siblings.
        mergedWakeExpired = true;
        signalBusAgentRunnerHostFailure(new Error("A merged reminder expired before delivery"));
      }
      if (state.activeRun) disruptions.observeClock(state.activeRun.lastProgressAt);
    };
    const idleRetryBudget = createRetryBackoffBudget(cfg.agent.retry);
    let idleRecoveryPromise: ReturnType<AiSdkPiAgent<ToolSet>["requestIdleRecovery"]> | null = null;
    const decideIdleRecovery = async (
      _idleError: unknown,
      { abortSignal }: { readonly abortSignal: AbortSignal },
    ) => {
      if (wakeExpired || mergedWakeExpired || interactiveHasExpired()) return "fail" as const;
      await liveParentSession?.cancelAll("parent idle timeout recovery");

      await retireProviderForRetry();
      const retryResult = await captureBusAgentRunnerOperation("idle retry backoff", () =>
        idleRetryBudget.next(abortSignal),
      );
      if (retryResult.isErr()) return "fail" as const;
      const decision = toIdleRetryDecision(retryResult.value);
      if (decision.status === "fail") return "fail" as const;
      const retry = decision.attempt;
      logger.warn(
        "agent idle timeout; retrying",
        formatBridgeLogContext({
          requestId: headers.request_id,
          sessionId: headers.session_id,
          attempt: retry.attempt,
          maxRetries: cfg.agent.retry.maxRetries,
          delayMs: retry.delayMs,
        }),
      );
      return "retry" as const;
    };
    const runIdleWatchdog =
      runProfile === "primary"
        ? createAgentRunIdleWatchdog({
            idleTimeoutMs: cfg.agent.idleTimeoutMs,
            onTimeout: (error) => {
              logger.warn(
                "agent run idle timeout",
                formatBridgeLogContext({
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                  idleTimeoutMs: cfg.agent.idleTimeoutMs,
                }),
              );
              customCommandAbortController?.abort();
              const agent = activeAgent;
              if (!agent) return;
              idleRecoveryPromise = agent.requestIdleRecovery(error, decideIdleRecovery);
            },
          })
        : null;
    const waitForRun = async <T>(
      promise: Promise<T>,
    ): Promise<ResultType<T, BusAgentRunnerOperationFailed>> => {
      let tracked: Promise<T>;
      tracked = promise.finally(() => {
        if (activeRunOperation === tracked) activeRunOperation = null;
      });
      activeRunOperation = tracked;
      if (!runIdleWatchdog) {
        return await captureBusAgentRunnerOperation("agent run wait", () => tracked);
      }

      while (true) {
        const waited = await captureBusAgentRunnerOperation("agent idle watchdog wait", () =>
          runIdleWatchdog.waitFor(tracked),
        );
        if (waited.isErr()) {
          const waitError = waited.error;
          const recovery = idleRecoveryPromise;
          if (waitError.failureKind !== "idle-timeout" || !recovery) return Result.err(waitError);
          const result = await recovery;
          if (idleRecoveryPromise === recovery) idleRecoveryPromise = null;
          if (
            result.status !== "retried" &&
            !(
              result.status === "superseded" &&
              (result.reason === "cancel" || result.reason === "interrupt")
            )
          ) {
            return Result.err(waitError);
          }
          runIdleWatchdog.restart();
          continue;
        }
        return Result.ok(waited.value);
      }
    };
    const waitForRunAtHost = async <T>(
      promise: Promise<T>,
      phase: "run" | "idle" = "run",
    ): Promise<T> => {
      const waited = await waitForRun(promise);
      // An idle wake may cross the deadline after a job was confirmed. The idle loop
      // can return to the question without sending the job to the model.
      if (phase !== "idle" || !deferredQuestions().some((call) => call.state === "pending"))
        requireCurrentInput();
      return unwrapOrSignalHostFailure(waited);
    };
    const getActiveRunOperation = (): Promise<unknown> | null => activeRunOperation;
    const waitForPreAgent = <T>(promise: Promise<T>): Promise<T> =>
      Promise.race([promise, preAgentCancellationPromise]);
    const markRunActivity = (source: "model" | "tool" | "subagent") => {
      publishAgentActivity(source);
      runIdleWatchdog?.reset();
    };

    const normalizeToolResultOutput = createToolResultOutputNormalizer({
      artifacts: params.toolResultArtifacts,
      owner: {
        requestId: next.requestId,
        sessionId: next.sessionId,
      },
      getOutputConfig: () => cfg.tools.output,
    });

    let liveParentSession: ReturnType<WorkflowLiveParentBridge["registerParent"]> | undefined;
    const workflowSubagentDispatcher = params.workflowSubagentDispatcher;
    const runWait = createRunWaitTracker((waiting) => {
      if (next.requestClient !== "native") return;
      params.nativeExecution?.waiting?.({ requestId: next.requestId, raw: next.raw }, waiting);
    });
    let continuationSignalVersion = 0;
    const continuationWaiters = new Set<() => void>();
    const notifyContinuationWaiters = () => {
      continuationSignalVersion += 1;
      const current = [...continuationWaiters];
      continuationWaiters.clear();
      for (const waiter of current) waiter();
    };
    const questionContinuation = new QuestionContinuation(next.questionResultIds);
    const stopQuestionNotifications = params.questions?.subscribe((requestId) => {
      if (requestId === next.requestId) notifyContinuationWaiters();
    });
    const stopJobNotifications = params.jobs?.subscribe(notifyContinuationWaiters);
    const news = new RunNews({ liveParent: () => liveParentSession, jobs: params.jobs, logger });
    const jobEventReader = { requestId: next.requestId, read: news.readJobs };
    let awaitJobRetries: RetryBudget | undefined;
    const hasPendingJobEvents = () =>
      params.jobs?.hasPendingEvents(next.sessionId, jobEventReader) ?? false;
    const waitForContinuationSignalSince = async (version: number, abortSignal?: AbortSignal) => {
      if (continuationSignalVersion !== version || abortSignal?.aborted) return;
      await new Promise<void>((resolve) => {
        const finish = () => {
          continuationWaiters.delete(finish);
          abortSignal?.removeEventListener("abort", finish);
          resolve();
        };
        continuationWaiters.add(finish);
        abortSignal?.addEventListener("abort", finish, { once: true });
      });
    };
    const waitForDeferredWake = async (
      liveParentSignalVersion: number,
      continuationVersion: number,
    ) => {
      if (!liveParentSession) {
        await waitForContinuationSignalSince(continuationVersion);
        return;
      }
      const controller = new AbortController();
      await Promise.race([
        liveParentSession.waitForSignalSince(liveParentSignalVersion, controller.signal),
        waitForContinuationSignalSince(continuationVersion, controller.signal),
        Bun.sleep(LIVE_PARENT_RECONCILE_MS),
      ]).finally(() => controller.abort());
    };

    // hasPendingEvents also reports true when storage cannot answer.
    const jobCanResumeQuestion = async (version: number, deferLookup: (error: Error) => never) => {
      const retries = storageRetries.fork();
      while (version === continuationSignalVersion) {
        const events = await params.jobs?.pendingEvents(next.sessionId, jobEventReader);
        if (version !== continuationSignalVersion || pastProgressDeadline()) return false;
        if (events) return events.length > 0;
        const controller = new AbortController();
        const again = await Promise.race([
          retries.wait(0),
          waitForContinuationSignalSince(version, controller.signal),
        ]).finally(() => controller.abort());
        if (version !== continuationSignalVersion || pastProgressDeadline()) return false;
        if (!again) return deferLookup(new Error("Could not read pending background job results"));
      }
      return false;
    };

    const waitForQuestion = async (
      pending: ReadonlySet<string>,
      version: number,
      parentSignal: number | undefined,
      deferJobLookup: (error: Error) => never,
    ) => {
      while (true) {
        if (parentSignal === undefined) await waitForContinuationSignalSince(version);
        else await waitForDeferredWake(parentSignal, version);
        if (shutdownAbortRequestIds.has(next.requestId) || cancelledByRequestId.has(next.requestId))
          return;

        // A notification can concern another wait or arrive long after the answer was stored.
        const current = deferredQuestions().filter((call) => pending.has(call.questionCallId));
        if (current.length !== pending.size || current.some((call) => call.state !== "pending"))
          return;
        const parent = liveParentSession?.snapshot();
        if (getActiveAgent()?.state.isStreaming) return;
        if (parent?.hasPendingCompletions && !pastProgressDeadline()) return;
        version = continuationSignalVersion;
        parentSignal =
          parent?.hasOutstandingRuns && !pastProgressDeadline() ? parent.signalVersion : undefined;
        if (hasPendingJobEvents() && (await jobCanResumeQuestion(version, deferJobLookup))) return;
      }
    };

    const toolAuthority = new LineageToolAuthority();
    state.activeRun = {
      ...(next.requestDeliveryId ? { requestDeliveryId: next.requestDeliveryId } : {}),
      requestId: next.requestId,
      sessionId: next.sessionId,
      requestClient: next.requestClient,
      runProfile,
      corePrimaryLineage: next.corePrimaryLineage,
      toolAuthority,
      questionContinuation,
      modelOverride: next.modelOverride,
      currentTurnUserId: next.currentTurnUserId,
      anthropicThinkingRepaired: next.recovery?.anthropicThinkingRepaired,
      finishedReply: undefined,
      lastProgressAt: queuedAt ?? runStartedAt,
      raw: next.raw,
      resolvedModelSpec: null,
      resolvedReasoning: undefined,
      resolvedProviderFamily: null,
      partialText: next.recovery?.partialText ?? "",
      liveParent: liveParentSession,
      hasPendingJobEvents,
      news,
      stopAwaitJobs: async () => {
        await params.jobs?.stopAwaitJobs(next.requestId, "user_stop");
      },
      materializeStoredMessages: null,
      rememberStoredMessages: (providerMessages, storedMessages) => {
        settleStoredMessageIdentityRemember(
          storedMessageIdentity.remember(providerMessages, storedMessages),
        );
      },
      notifyWaiters: notifyContinuationWaiters,
      flushOutput: outputPublisher.flush,
      setCurrentTurnContext: () => undefined,
      cancel: () => {
        if (state.activeRun) state.activeRun.acceptsInput = false;
        state.activeRun?.cancelled.resolve("cancelled");
        cancelledByRequestId.add(headers.request_id);
        void params.jobs?.stopAwaitJobs(next.requestId, "user_stop");
        notifyContinuationWaiters();
        customCommandAbortController?.abort();
        rejectPreAgentCancellation?.(new PreAgentRunCancelledError());
        rejectPreAgentCancellation = null;
      },
      started: false,
      acceptsInput: true,
      cancelled: Promise.withResolvers(),
      startedAt: runStartedAt,
      activeTools: new Map(),
      retainedRequestDeliveries: new Map(
        next.retainedRequestDeliveries?.map(
          ({ requestDeliveryId, outcome }) => [requestDeliveryId, outcome] as const,
        ),
      ),
      checkpointedRetainedRequestDeliveryIds: new Set(
        next.retainedRequestDeliveries?.map(({ requestDeliveryId }) => requestDeliveryId),
      ),
      retainedRequestDeliveryByInputId: new Map(),
      heldDiscordInput: discordInputKeys([
        ...(next.storedRecoveryCheckpoint ?? []),
        ...next.storedMessages,
      ]),
      queuedControlEntries: new Map(),
      unreadControls,
      unreadJoinedDeliveryIds: new Set(),
      journalHandle: null,
      nativeOutput,
      mcpImages,
      checkpointWriter: {
        disabled: false,
        pending: null,
        operation: null,
        closed: false,
        abandoned: false,
        retryInputIds: new Set(),
        inFlightInputIds: null,
        deferredInputIds: new Set(),
        lastCommittedAnthropicThinkingRepaired: next.recovery?.anthropicThinkingRepaired === true,
        lastCommittedProviderMessages: next.recovery?.checkpointMessages ?? [],
        lastCommittedStoredMessages: next.storedRecoveryCheckpoint ?? [],
        retainedPredecessorStoredMessages: next.previousRecoveryCheckpoint?.messages ?? [],
      },
    };
    if (recoveredCancel) state.activeRun.cancel();

    let initialMessages: ModelMessage[] = [];
    const parsedCustomCommand =
      next.recovery || restoredQuestions.length ? null : parseCustomCommandFromRaw(next.raw);
    let customCommandInput: Omit<
      Parameters<typeof buildCustomCommandMessages>[0],
      "provider"
    > | null = null;
    let initialMessagesEndWithGeneratedContext = false;
    const recoveredResponse = next.recovery?.response;
    const recoveredResponseStart = recoveredResponse?.start ?? recoveredInputEnd;
    let responseStartIndex = recoveredResponseStart ?? 0;
    let repairedCheckpointPending = false;
    let recoveredAnthropicThinking = next.recovery?.anthropicThinkingRepaired === true;
    let transcriptHasCompactionCheckpoint = corePrimaryLineageHasCompactionCheckpoint(
      next.corePrimaryLineage,
    );
    const runStats: {
      totalUsage?: LanguageModelUsage;
      finalMessages?: ModelMessage[];
      lastTurnFinishReason?: FinishReason;
    } = {};
    const runSpeed = createRunSpeedTracker();
    let completedCompactionCount = recoveredResponse?.compactionCount ?? 0;
    const streamWarnings: CallWarning[] = [];
    let modelCapabilityInfo: ModelCapabilityInfo | null = null;
    let costEstimateStatus: "estimated" | "unavailable" = "unavailable";
    let costEstimateReason: string | undefined;
    let roundEstimatedCostUsdTotal: number | undefined;
    let roundEstimatedCostCount = 0;

    let resolvedModelLabel = "unknown";
    let resolvedModelId: string | undefined;
    let resolvedProviderName: string | undefined;
    let resolvedModelSpec: string | undefined;
    let resolvedProviderFamily: HistoryProviderState["lastFamily"] = "ai-sdk";
    let telemetryTurns = 0;
    let telemetryToolCallCount = 0;
    let telemetryDidSwitchModel = false;
    let telemetryAccumulatedUsage: LanguageModelUsage | undefined;
    const resolveTelemetryTransport = (provider: string | undefined): string => {
      const observed = getActiveAgent()?.getLastExecutionTransport();
      if (observed) return observed;
      if (provider === "claude-code") return "claude-code";
      return "ai-sdk";
    };
    const emitTelemetryAgentRun = (params: {
      readonly status: "resolved" | "cancelled" | "failed";
      readonly durationMs: number;
      readonly provider?: string;
      readonly modelId?: string;
      readonly modelSpec?: string;
      readonly ttftMs?: number | null;
      readonly transcriptMessageCount?: number;
      readonly estimatedCostUsd?: number;
      readonly errorTag?: string;
      readonly statusCode?: number;
    }): void => {
      if (!isTelemetryUsageCaptureActive()) return;
      Result.try({
        try: () => {
          const surface = isHeartbeatSessionId(headers.session_id)
            ? "heartbeat"
            : (headers.request_client ?? "unknown");
          const usage = telemetryAccumulatedUsage ?? runStats.totalUsage;
          captureTelemetryAgentRun({
            status: params.status,
            surface,
            isSubagent: runProfile !== "primary",
            isWorkflow: workflowHint !== null,
            isHeartbeat: isHeartbeatSessionId(headers.session_id),
            provider: params.provider,
            modelId: params.modelId,
            modelSpec: params.modelSpec,
            transport: resolveTelemetryTransport(params.provider),
            didSwitchModel: telemetryDidSwitchModel,
            durationMs: params.durationMs,
            ttftMs: params.ttftMs,
            turns: telemetryTurns,
            toolCallCount: telemetryToolCallCount,
            compacted: completedCompactionCount > 0 || transcriptHasCompactionCheckpoint,
            transcriptMessageCount: params.transcriptMessageCount,
            inputTokens: usage?.inputTokens,
            outputTokens: usage?.outputTokens,
            totalTokens: usage?.totalTokens,
            noCacheTokens: usage?.inputTokenDetails.noCacheTokens,
            cacheReadTokens: usage?.inputTokenDetails.cacheReadTokens,
            cacheWriteTokens: usage?.inputTokenDetails.cacheWriteTokens,
            textTokens: usage?.outputTokenDetails.textTokens,
            reasoningTokens: usage?.outputTokenDetails.reasoningTokens,
            estimatedCostUsd: params.estimatedCostUsd,
            requestId: headers.request_id,
            sessionId: headers.session_id,
            errorTag: params.errorTag,
            statusCode: params.statusCode,
          });
        },
        catch: () => undefined,
      });
    };
    let requestTerminalKind: "completed" | "failed" | "cancelled" = "failed";
    let shouldTerminalizeRequest = true;
    let failureDetail: string | null = null;
    let terminalMarkerAttempted = false;
    let terminalMarkerOperation: Promise<void> | null = null;
    let terminalSurfaceWriteAttempted = false;
    let terminalSurfaceWriteInitiated = false;
    let hasFinishedAnswer = next.recovery?.finishedReply !== undefined;
    let nativeTerminalPublished = nativeOutput === undefined;
    const publishNativeTerminal = async (kind: typeof requestTerminalKind): Promise<boolean> => {
      if (!nativeOutput || nativeTerminalPublished) return true;
      const state = ({ completed: "complete", cancelled: "canceled", failed: "failed" } as const)[
        kind
      ];
      const result = await nativeOutput.terminal(state);
      if (result.isErr()) {
        shouldTerminalizeRequest = false;
        logger.error(
          "native output prevented request terminalization",
          formatBridgeTaggedErrorForLog(result.error, {
            requestId: next.requestId,
            sessionId: next.sessionId,
          }),
        );
        return false;
      }
      nativeTerminalPublished = true;
      return true;
    };
    let replayDeadline: number | undefined;
    /** The journal and the store need the same one, also when the run ends without a final text. */
    const finalReplayDeadline = (): number =>
      (replayDeadline ??=
        outputPublisher.getFinalReplayDeadline() ?? Date.now() + OUTPUT_STREAM_TTL_SECONDS * 1_000);
    const markActiveRunTerminal = (): void => {
      if (
        terminalMarkerAttempted ||
        terminalPanic ||
        !shouldTerminalizeRequest ||
        !nativeTerminalPublished
      )
        return;
      const run = state.activeRun;
      if (!run || run.checkpointWriter.abandoned) return;
      terminalMarkerAttempted = true;
      const outcome = {
        kind: requestTerminalKind,
        ...(next.expired ? { code: "interactive-expired" } : {}),
        ...(wakeExpired ? { code: "schedule-expired" } : {}),
      } as const;
      terminalMarkerOperation = (async () => {
        await flushRunCheckpointWriter(run);
        if (terminalPanic || run.checkpointWriter.abandoned) return;
        markRunTerminal(run, outcome, finalReplayDeadline());
      })();
    };
    /** A run that ends before it has an agent leaves what its checkpoint has from before the restart. */
    const readUnfinishedRun = () => {
      const { recovery } = next;
      const held = runStats.finalMessages ?? activeAgent?.getRecoverableMessages();
      const messages = buildSafeRecoveryCheckpoint(held ?? recovery?.checkpointMessages ?? []);
      const start = held ? responseStartIndex : (recoveredResponseStart ?? recoveredReply?.start);
      return { messages, response: start === undefined ? [] : messages.slice(start) };
    };
    /** Without any message, a prompt shows the text of the chat, which also has the error. */
    const withInterruptedText = (
      messages: readonly ModelMessage[],
      response: readonly ModelMessage[],
    ): ModelMessage[] => {
      const text = interruptedReplyText(state.activeRun?.partialText ?? "", response);
      if (!text || messages.length === 0) return [...messages];
      return [...messages, { role: "assistant", content: text }];
    };
    const selectUnfinishedRunMessages = () => {
      const { messages, response } = readUnfinishedRun();
      const isNative = next.requestClient === "native";
      const known: readonly ModelMessage[] =
        isNative && messages.length === 0 ? next.messages : messages;
      // The steps that a compaction summarized stand only in its summary.
      const needsAll =
        ownsSessionHistory ||
        completedCompactionCount > 0 ||
        (isNative && recoveredAnthropicThinking);
      if (needsAll) return withInterruptedText(known, response);
      const own = isNative
        ? selectNativeRunMessages(known, headers.request_id, next.messages)
        : response;
      return withInterruptedText(own, response);
    };
    /** The next save of a heartbeat deletes this run with the links of its messages, so the links move first. */
    const saveHeartbeatHandoffs = async (
      responseMessages: readonly ModelMessage[],
    ): Promise<void> => {
      const { transcriptStore } = params;
      if (!transcriptStore || !isHeartbeatRun) return;
      const persisted = await captureBusAgentRunnerOperation(
        "heartbeat handoff transcript persistence",
        () =>
          persistHeartbeatSurfaceHandoffs({
            logger,
            transcriptStore,
            requestId: headers.request_id,
            requestClient: headers.request_client,
            sessionId: headers.session_id,
            modelLabel: resolvedModelLabel,
            responseMessages,
          }),
      );
      persisted.tapError((error) =>
        logger.error(
          "failed to persist heartbeat handoff transcripts",
          formatBridgeTaggedErrorForLog(error, {
            requestId: headers.request_id,
            sessionId: headers.session_id,
          }),
        ),
      );
    };
    const saveUnfinishedRun = async (finalText: string): Promise<void> => {
      const { transcriptStore } = params;
      if (!transcriptStore) return;
      await saveHeartbeatHandoffs(readUnfinishedRun().response);
      const persisted = await captureBusAgentRunnerOperation(
        "unfinished run transcript persistence",
        async () => {
          // A process that ended before it closed the request may have stored its answer.
          const stored = transcriptStore.getRequestTranscript?.({ requestId: headers.request_id });
          if (readUnfinishedRun().response.length === 0 && stored?.unwrapOr(null)?.messages.length)
            return Result.ok(undefined);
          const unfinished = selectUnfinishedRunMessages();
          // A wake that ended before it read its history must not replace it.
          if (isHeartbeatRun && unfinished.length === 0) return Result.ok(undefined);
          const persistedMessages = await projectTranscriptMessagesForPersistence({
            identityProjection: storedMessageIdentity,
            providerMessages: unfinished,
            blobStore: params.blobStore,
            transcriptStore,
          });
          const lineage = resolveTerminalCorePrimaryLineage({
            lineage: state.activeRun?.corePrimaryLineage ?? next.corePrimaryLineage,
            requestId: headers.request_id,
            sessionId: headers.session_id,
            transcriptStore,
          });
          return saveTranscript(transcriptStore, {
            requestId: headers.request_id,
            sessionId: headers.session_id,
            requestClient: headers.request_client,
            messages: persistedMessages,
            finalText,
            modelLabel: resolvedModelLabel,
            loadedCatalogIds: toolAuthority.snapshot(),
            promptComposedTs: next.promptComposedTs,
            replacesSessionHistory: isHeartbeatRun,
            ...(runProfile === "primary"
              ? {
                  providerState: resolveCorePrimaryTranscriptProviderState({
                    targetFamily: resolvedProviderFamily,
                    lineage,
                    transcriptStore,
                  }),
                  ...persistedCompleteLineage(lineage),
                }
              : {}),
          });
        },
      );
      persisted
        .andThen((saved) => saved)
        .match({
          ok: () => undefined,
          err: (error) =>
            logger.error(
              "failed to persist transcript of an unfinished run",
              formatBridgeTaggedErrorForLog(error, {
                requestId: headers.request_id,
                sessionId: headers.session_id,
              }),
            ),
        });
    };
    let replyAnnounced = false;
    const announceReply = async (): Promise<void> => {
      if (replyAnnounced) return;
      await announceAnswerRun(next, outputPublisher, headers);
      replyAnnounced = true;
    };
    const publishTerminalResponseText = async (
      input: Parameters<typeof outputPublisher.publishResponseText>[0],
      terminalKind: typeof requestTerminalKind = requestTerminalKind,
    ): Promise<void> => {
      // A run can end before it has begun its answer.
      await announceReply();
      await numberLastText(next.requestId, outputPublisher);
      terminalSurfaceWriteAttempted = true;
      if (
        nativeOutput &&
        !nativeHasText &&
        input.delivery !== "skip" &&
        input.finalText.length > 0
      ) {
        nativeOutput.textStart({
          partId: "terminal",
          stepId: nativeStepId(),
          phase: "final_answer",
        });
        nativeOutput.textDelta("terminal", input.finalText);
        nativeHasText = true;
      }
      if (!(await publishNativeTerminal(terminalKind))) return;
      await outputPublisher.publishResponseText(input);
      terminalSurfaceWriteInitiated = true;
      requestTerminalKind = terminalKind;
      markActiveRunTerminal();
      await terminalMarkerOperation;
    };
    const leaveAccepted = (failure: Error) => {
      shouldTerminalizeRequest = false;
      preserveWorkflowClaim = true;
      logger.error(
        "request stays accepted because its result could not be confirmed",
        formatBridgeTaggedErrorForLog(failure, {
          requestId: headers.request_id,
          sessionId: headers.session_id,
        }),
      );
      return { status: "return", value: undefined } as const;
    };
    /** An earlier process ended this request, and stopped before it closed the delivery. */
    const endByReceipt = async (receipt: WorkflowRequestTerminalReceipt): Promise<void> => {
      headers.workflow_dispatch_epoch = receipt.dispatchEpoch;
      requestTerminalKind = receipt.state === "resolved" ? "completed" : receipt.state;
      if (receipt.state !== "resolved") failureDetail = receipt.detail ?? receipt.state;
      await publishCurrentLifecycle({
        state: receipt.state,
        detail: receipt.detail ?? undefined,
      });
    };
    const handled = (async () => {
      const runResult = await captureBusAgentRunnerOperation(
        "agent queue run",
        async () => {
          liveParentSession = params.workflowLiveParentBridge?.registerParent({
            parentRequestId: next.requestId,
            interruptedCall: (toolCallId) =>
              getActiveAgent()?.state.messages.some(
                (message) =>
                  message.role === "tool" &&
                  message.content.some(
                    (part) =>
                      part.type === "tool-result" &&
                      part.toolCallId === toolCallId &&
                      part.output.type.startsWith("error-"),
                  ),
              ) ?? false,
            onActivity: () => markRunActivity("subagent"),
            publishToolStatus: publishNonAgentToolStatus,
          });
          await liveParentSession?.ready;
          if (state.activeRun) state.activeRun.liveParent = liveParentSession;
          const runJournalHandle = next.requestDeliveryId
            ? (next.journalHandle ??
              openRunJournal({
                requestDeliveryId: next.requestDeliveryId,
                requestId: next.requestId,
                sessionId: next.sessionId,
              }))
            : null;
          toolAuthority.select(
            next.loadedCatalogIds ??
              (runProfile === "primary"
                ? resolveCorePrimaryLoadedCatalogIds({
                    lineage: next.corePrimaryLineage,
                    transcriptStore: params.transcriptStore,
                  })
                : []),
          );
          if (state.activeRun) state.activeRun.journalHandle = runJournalHandle;
          requireCurrentInput();
          const looksLikeWorkflowRequest =
            next.requestId.startsWith("wfr:") || next.sessionId.startsWith("workflow:");
          if (workflowHint || looksLikeWorkflowRequest) {
            if (!workflowHint || !params.durableWorkflowStore) {
              return signalBusAgentRunnerHostFailure(
                new Error("Workflow request is missing server-issued dispatch authority"),
              );
            }
            const authorized = await params.durableWorkflowStore.takeWorkflowRequest({
              ...workflowHint,
              requestId: next.requestId,
              sessionId: next.sessionId,
              platform: next.requestClient,
              ownerId: workflowRunnerOwnerId,
            });
            if (!authorized) {
              const receipt = unwrapOrSignalHostFailure(
                params.durableWorkflowStore.getWorkflowRequestTerminalReceipt(next.requestId),
              );
              if (receipt) return endByReceipt(receipt);
              return signalBusAgentRunnerHostFailure(
                new Error("Workflow request is inactive, or another live runner has it"),
              );
            }
            workflowDispatchEpoch = authorized.policy.dispatchEpoch;
            headers.workflow_dispatch_epoch = workflowDispatchEpoch;
            workflowRequestClaimed = true;
            workflowPolicy = authorized.policy;
            const fallbackClient = authorized.policy.originSession.client;
            const fallbackProtocol = fallbackClient
              ? params.surfaceProtocolResolver?.resolve(fallbackClient)
              : null;
            trustedFallbackSurface =
              authorized.policy.originSession.sessionId &&
              fallbackProtocol &&
              authorized.policy.originSession.userId
                ? {
                    platform: fallbackProtocol.platform,
                    sessionId: authorized.policy.originSession.sessionId,
                    userId: authorized.policy.originSession.userId,
                  }
                : null;
            if (trustedFallbackSurface && runProfile !== "primary")
              subagentConversation = resolveSubagentConversation({
                workflows: params.durableWorkflowStore,
                runId: authorized.policy.runId,
                threadRef: conversationThreadRef(
                  trustedFallbackSurface.platform,
                  trustedFallbackSurface.sessionId,
                ),
                onReadError: (error) =>
                  logger.warn("subagent conversation ids unavailable", {
                    requestId: next.requestId,
                    ...formatTaggedErrorForLog(error),
                  }),
              });
            workflowClaimTimer = setInterval(() => {
              // The store is closed next.
              if (stopped) return;
              const refreshed = params.durableWorkflowStore?.refreshWorkflowRequestClaim(
                next.requestId,
                workflowRunnerOwnerId,
                Date.now(),
              );
              if (refreshed === false) {
                state.activeRun?.cancel();
                activeAgent?.abort();
              }
            }, WORKFLOW_REQUEST_CLAIM_HEARTBEAT_MS);
            workflowClaimTimer.unref?.();
          }
          if (workflowPolicy) {
            const validatedPolicy = assertWorkflowDispatchPolicy(workflowPolicy, subagentMeta);
            unwrapOrSignalHostFailure(validatedPolicy);
          }
          const resolvedStableNamedContinuation = resolveCoreStableNamedContinuation({
            runProfile,
            sessionId: next.sessionId,
            workflowPolicy,
          });
          const stableNamedContinuation = unwrapOrSignalHostFailure(
            resolvedStableNamedContinuation,
          );
          const maxSubagentDepth = subagents.maxDepth;
          if (subagentMeta.depth > maxSubagentDepth) {
            const detail = `subagent depth ${subagentMeta.depth} exceeds maxDepth=${maxSubagentDepth}`;
            await publishCurrentLifecycle({
              state: "failed",
              detail,
              output: `Error: ${detail}`,
            });
            await publishTerminalResponseText({
              finalText: `Error: ${detail}`,
              adds: true,
            });
            return;
          }

          let lifecycleDetail: string | undefined;
          if (next.recovery) {
            lifecycleDetail = "resumed after server restart";
          } else {
            switch (next.queue) {
              case "prompt":
                lifecycleDetail = undefined;
                break;
              case "steer":
              case "followUp":
              case "interrupt":
                lifecycleDetail = `coerced queue=${next.queue} to prompt (no active run)`;
                break;
              default: {
                const _exhaustive: never = next.queue;
                lifecycleDetail = _exhaustive;
                break;
              }
            }
          }
          await publishCurrentLifecycle({
            state: "running",
            detail: lifecycleDetail,
          });
          await announceReply();
          requireCurrentInput();

          if (parsedCustomCommand) {
            if (runProfile === "primary" && next.requestClient === "discord") {
              next.corePrimaryLineage = degradeCorePrimaryLineageForMutation(
                "custom-command-tool-insertion",
                next.corePrimaryLineage?.currentCanonicalStart,
              );
              if (state.activeRun) state.activeRun.corePrimaryLineage = next.corePrimaryLineage;
            }
            const toolCallId = buildCustomCommandToolCallId(
              next.requestId,
              parsedCustomCommand.name,
            );
            const display = `${CUSTOM_COMMAND_TOOL_NAME} ${parsedCustomCommand.text}`;
            activeCustomCommandTool = { toolCallId, display };

            await publishNonAgentToolStatus({
              toolCallId,
              status: "start",
              display,
            });

            let output: CustomCommandResult = { type: "json", value: null };
            let customError = parsedCustomCommand.error ?? null;
            const command = params.customCommands?.get(parsedCustomCommand.name) ?? null;

            if (!customError && !params.customCommands) {
              customError = "Custom command manager is unavailable.";
            }
            if (!customError && !command) {
              customError = `Unknown custom command '${parsedCustomCommand.name}'.`;
            }

            if (!customError && command && params.customCommands) {
              const beforeExecute = () => {
                if (
                  cancelledByRequestId.has(headers.request_id) ||
                  customCommandAbortController?.signal.aborted
                )
                  return signalBusAgentRunnerHostFailure(new PreAgentRunCancelledError());
                requireCurrentInput();
              };
              beforeExecute();
              customCommandAbortController = new AbortController();
              runIdleWatchdog?.start();
              await (async () => {
                const executed = await waitForPreAgent(
                  waitForRunAtHost(
                    params.customCommands!.execute({
                      command,
                      beforeExecute,
                      args: parsedCustomCommand.args,
                      context: {
                        cwd,
                        dataDir: env.dataDir,
                        commandDir: command.dir,
                        commandName: command.def.name,
                        requestId: next.requestId,
                        sessionId: next.sessionId,
                        abortSignal: customCommandAbortController!.signal,
                        reportActivity: () => markRunActivity("tool"),
                      },
                    }),
                  ),
                );
                executed.match({
                  ok: (value) => {
                    output = value;
                  },
                  err: (error) => {
                    customError = error.message;
                  },
                });
              })().finally(() => {
                runIdleWatchdog?.pause();
                customCommandAbortController = null;
              });
            }

            const customCancelled = cancelledByRequestId.has(headers.request_id);

            if (customCancelled) {
              requestTerminalKind = "cancelled";
              const finalText = "Cancelled.";
              await publishNonAgentToolStatus({
                toolCallId,
                status: "end",
                display,
                ok: false,
                error: "cancelled by interrupt",
              });
              activeCustomCommandTool = null;
              await publishCurrentLifecycle({
                state: "cancelled",
                detail: "cancelled by interrupt",
                output: finalText,
              });
              await publishTerminalResponseText({ finalText, adds: true });
              return;
            }

            if (customError) {
              output = { type: "error-text", value: customError };
            }

            output = await waitForPreAgent(
              Promise.resolve(
                normalizeToolResultOutput(output, {
                  toolCallId,
                  toolName: CUSTOM_COMMAND_TOOL_NAME,
                }),
              ),
            );

            customCommandInput = {
              toolCallId,
              name: parsedCustomCommand.name,
              args: parsedCustomCommand.args,
              prompt: parsedCustomCommand.prompt,
              text: parsedCustomCommand.text,
              source: parsedCustomCommand.source,
              output,
            };

            await publishNonAgentToolStatus({
              toolCallId,
              status: "end",
              display,
              ok: !customError,
              error: customError ?? undefined,
            });
            activeCustomCommandTool = null;

            if (customError) {
              const finalText = buildCustomCommandFailureFinalText({
                commandText: parsedCustomCommand.text,
                normalizedOutput: output,
              });
              resolvedModelLabel = CUSTOM_COMMAND_TOOL_NAME;

              if (params.transcriptStore) {
                const storedCustomMessages = projectStoredMessagesV1([
                  ...buildCustomCommandMessages({ ...customCommandInput, provider: "" }),
                  {
                    role: "assistant",
                    content: finalText,
                  } satisfies ModelMessage,
                ]);
                const persisted = storedCustomMessages.andThen((messages) =>
                  params.transcriptStore!.saveRequestTranscript({
                    requestId: headers.request_id,
                    sessionId: headers.session_id,
                    requestClient: headers.request_client,
                    messages:
                      next.requestClient === "native"
                        ? [...next.storedMessages, ...messages]
                        : messages,
                    finalText,
                    modelLabel: resolvedModelLabel,
                    loadedCatalogIds: toolAuthority.snapshot(),
                  }),
                );
                if (persisted.isErr()) {
                  logger.error(
                    "failed to persist transcript after custom command error",
                    formatBridgeLogContext({
                      requestId: headers.request_id,
                      sessionId: headers.session_id,
                      errorTag: persisted.error.name,
                      errorMessage: persisted.error.message,
                    }),
                  );
                }
              }

              await publishCurrentLifecycle({
                state: "failed",
                detail: customError,
                output: finalText,
              });
              await publishTerminalResponseText({ finalText, adds: true });

              logger.warn(
                "custom command failed",
                formatBridgeLogContext({
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                  commandName: parsedCustomCommand.name,
                  errorMessage: customError,
                }),
              );
              return;
            }
          }

          const requestModelOverride =
            runProfile === "primary"
              ? (next.modelOverride ?? parseRequestModelOverrideFromRaw(next.raw) ?? undefined)
              : next.modelOverride;
          if (
            workflowPolicy &&
            requestModelOverride !== undefined &&
            requestModelOverride !== workflowPolicy.resolvedModelRequest.alias &&
            requestModelOverride !== workflowPolicy.resolvedModelRequest.spec
          ) {
            return signalBusAgentRunnerHostFailure(
              new Error("Workflow request model does not match the approved operation policy"),
            );
          }
          // Another delivery can reload cfg while this run awaits preparation.
          const modelCapabilityConfig = cfg.models.capability;
          const modelCapability = new ModelCapability({
            forceUnknownProviders: modelCapabilityConfig?.forceUnknownProviders ?? [
              "openai-compatible",
            ],
            overrides: modelCapabilityConfig?.overrides ?? {},
          });
          const resolvedModelPlan = resolveAgentRunModelResult({
            cfg,
            runProfile,
            requestModelOverride,
            reasoningOverride: subagentMeta.reasoning,
            resolvedModelRequest:
              workflowPolicy?.resolvedModelRequest ?? next.nativeResolvedModelRequest,
          });
          const modelPlan = unwrapOrSignalHostFailure(resolvedModelPlan);
          const initialResolvedModel = modelPlan.head;
          nativeOutput?.model(initialResolvedModel.spec, initialResolvedModel.reasoning);
          resolvedModelLabel = initialResolvedModel.modelId;
          resolvedModelId = initialResolvedModel.modelId;
          resolvedProviderName = initialResolvedModel.provider;
          resolvedModelSpec = initialResolvedModel.spec;
          resolvedProviderFamily = classifyHistoryProviderFamily({
            type: initialResolvedModel.provider,
          });
          if (state.activeRun) {
            state.activeRun.resolvedModelSpec = initialResolvedModel.spec;
            state.activeRun.resolvedReasoning = initialResolvedModel.reasoning;
            state.activeRun.resolvedProviderFamily = resolvedProviderFamily;
          }

          const skillsSection = await waitForPreAgent(
            maybeBuildSkillsSectionForPrimary(
              next.requestClient,
              next.authenticatedOrigin?.platform,
            ),
          );

          const sessionConfigId = parseSessionConfigIdFromRaw(next.raw) ?? sessionId;
          const discordSessionContext =
            next.requestClient === "discord"
              ? params.resolveDiscordSessionContext?.(sessionId)
              : null;
          const rawParentChannelId = parseParentChannelIdFromRaw(next.raw);
          const rawGuildId = parseGuildIdFromRaw(next.raw);
          const parentChannelId =
            rawParentChannelId ?? discordSessionContext?.parentChannelId ?? undefined;
          const guildId = rawGuildId ?? discordSessionContext?.guildId ?? undefined;
          const legacyConfigFallbackId =
            sessionConfigId === sessionId ? undefined : sessionConfigId;
          const sessionConfig = resolveRouterSessionConfig(cfg, {
            sessionId,
            parentChannelId,
            guildId: guildId ?? legacyConfigFallbackId,
          });
          let safetyMode: SessionSafetyMode =
            next.restoredSafetyMode ??
            (next.requestClient === "discord" && discordSessionContext === undefined
              ? "restricted"
              : resolveSessionSafetyMode(
                  cfg,
                  sessionId,
                  discordSessionContext?.parentChannelId ?? undefined,
                  discordSessionContext?.guildId ?? undefined,
                ));
          const heartbeatAuthority = workflowPolicy
            ? workflowPolicy.originSession.client === "unknown" &&
              workflowPolicy.originSession.userId === null &&
              isHeartbeatSessionId(workflowPolicy.originSession.sessionId ?? "")
            : runProfile === "primary" && isHeartbeatSessionId(next.sessionId);
          if (heartbeatAuthority) {
            controlCapability =
              (await params.issueHeartbeatCapability?.({
                profile: runProfile,
                requestId: next.requestId,
                sessionId: next.sessionId,
                requestClient: next.requestClient,
                canonicalCwd: workflowPolicy?.cwd ?? cwd,
                expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1_000,
              })) ?? null;
            if (!controlCapability) {
              return signalBusAgentRunnerHostFailure(
                new Error("Heartbeat request is missing server-issued Level-2 authority"),
              );
            }
            safetyMode = "trusted";
          } else if (
            workflowPolicy ||
            (params.surfaceProtocolResolver?.resolve(next.requestClient) ?? null) !== null
          ) {
            let capabilityOrigin: AuthenticatedSurfaceOrigin | undefined = next.authenticatedOrigin;
            if (trustedFallbackSurface) {
              const protocol = getBuiltinSurfaceProtocol(trustedFallbackSurface.platform);
              capabilityOrigin = {
                platform: protocol.platform,
                userId: trustedFallbackSurface.userId,
                sessionRef: protocol.refs.createSessionRef(trustedFallbackSurface.sessionId),
              } as AuthenticatedSurfaceOrigin;
            }
            const issuedControl = await params.issueControlCapability?.({
              requestId: next.requestId,
              sessionId: next.sessionId,
              requestClient: next.requestClient,
              profile: runProfile,
              canonicalCwd: workflowPolicy?.cwd ?? cwd,
              safetyMode,
              expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1_000,
              ...(capabilityOrigin ? { authenticatedOrigin: capabilityOrigin } : {}),
              ...(next.verifiedIngress === undefined
                ? {}
                : { verifiedIngress: next.verifiedIngress }),
            });
            if (!issuedControl) {
              return signalBusAgentRunnerHostFailure(
                new Error(
                  "Native profile request is missing server-issued Level-2 control authority",
                ),
              );
            }
            controlCapability = issuedControl.capability;
            safetyMode = issuedControl.safetyMode ?? safetyMode;
            if (issuedControl.authenticatedOrigin) {
              trustedFallbackSurface = {
                platform: issuedControl.authenticatedOrigin.platform,
                sessionId: issuedControl.authenticatedOrigin.sessionRef.channelId,
                userId: issuedControl.authenticatedOrigin.userId,
              };
            }
          }
          const { requestDelivery } = params;
          if (next.acceptedWork && requestDelivery) {
            const work = { ...next.acceptedWork, safetyMode };
            const savedMode = await retryTemporary(
              storageRetries.fork(),
              async () =>
                requestDelivery.replaceAcceptedWork({
                  requestDeliveryId: work.requestDeliveryId,
                  requestId: work.requestId,
                  work,
                }),
              (error) => (error._tag === "RequestDeliverySqliteFailure" ? 0 : null),
            );
            if (savedMode.isErr()) {
              // A restart can reuse the provisional answer number while this write is outstanding.
              resultUnstored = savedMode.error._tag === "RequestDeliverySqliteFailure";
              return signalBusAgentRunnerHostFailure(savedMode.error);
            }
            next.acceptedWork = work;
            requireCurrentInput();
          }
          runSafetyMode = safetyMode;

          const additionalSessionPrompts = await waitForPreAgent(
            resolveSessionAdditionalPrompts({
              entries: sessionConfig.additionalPrompts,
              onWarn: (warning) => {
                logger.warn("skipping invalid session additionalPrompts entry", {
                  requestId: next.requestId,
                  sessionId,
                  sessionConfigId,
                  reason: warning.reason,
                  value: warning.value,
                  filePath: warning.filePath,
                  error: warning.error,
                });
              },
            }),
          );

          const heartbeatContext = buildHeartbeatContextMessage({
            cfg,
            requestId: next.requestId,
            sessionId: next.sessionId,
            runProfile,
            safetyMode,
            nowMs: Date.now(),
          });

          const buildSystemPrompt = (resolved: ResolvedModelRef): string =>
            buildAgentRunSystemPrompt({
              cfg,
              runProfile,
              requestClient: next.requestClient,
              resolved,
              skillsSection,
              additionalSessionPrompts,
              messages: next.messages,
              safetyMode,
              ...(subagentConversation ? { subagentConversation } : {}),
            });

          const workspaceSystemPrompt = selectWorkspaceSystemPrompt({
            profile: runProfile,
            primarySystemPrompt: cfg.agent.systemPrompt,
            workerSystemPrompt: cfg.agent.workerSystemPrompt,
          });

          let seededSessionMessages: ModelMessage[] = [];
          let seededStoredMessages: StoredMessageV1[] = [];
          let seededSessionTranscript: TranscriptSnapshot | null = null;
          const seededState: {
            loadedCatalogIds: string[];
            providerState?: HistoryProviderState;
          } = { loadedCatalogIds: [] };
          const applyDecodedTranscript = (
            decoded: ResultType<TranscriptSnapshot | null, TranscriptStoreReadError>,
          ): void => {
            if (decoded.isErr()) {
              if (isHeartbeatRun && TranscriptStoreSqliteDriverFailure.is(decoded.error))
                return signalBusAgentRunnerHostFailure(decoded.error);
              logger.warn(
                "failed to decode session continuation transcript",
                formatBridgeTaggedErrorForLog(decoded.error, {
                  requestId: next.requestId,
                  sessionId: next.sessionId,
                }),
              );
              return;
            }
            const latest = decoded.value;
            if (!latest || latest.messages.length === 0) return;
            if (isHeartbeatRun && !isHeartbeatHistory(latest)) return;
            const repaired = repairLoadedHistory({
              messages: latest.messages,
              logger,
              requestId: next.requestId,
              sessionId: next.sessionId,
            });
            seededStoredMessages = repaired?.messages ?? [...latest.messages];
            seededSessionTranscript = { ...latest, messages: seededStoredMessages };
            seededState.loadedCatalogIds = [...(latest.loadedCatalogIds ?? [])];
            seededState.providerState = latest.providerState ?? undefined;
            logger.info(
              "session continuation seeded from transcript",
              formatBridgeLogContext({
                requestId: next.requestId,
                sessionId: next.sessionId,
                fromRequestId: latest.requestId,
                messagesSeeded: latest.messages.length,
              }),
            );
          };
          if (!next.recovery && ownsSessionHistory && params.transcriptStore) {
            const loadedTranscript = await captureBusAgentRunnerOperation(
              "session continuation transcript load",
              () =>
                stableNamedContinuation
                  ? params.transcriptStore?.getLatestCompleteNamedTranscript?.({
                      requestClient: stableNamedContinuation.requestClient,
                      sessionId: next.sessionId,
                      excludeRequestId: next.requestId,
                    })
                  : params.transcriptStore?.getLatestTranscriptBySession?.({
                      sessionId: next.sessionId,
                      // A follow-up that its wake did not read runs under the ID of that wake,
                      // whose row is then the only one.
                      ...(isHeartbeatRun ? {} : { excludeRequestId: next.requestId }),
                    }),
            );
            if (loadedTranscript.isErr()) {
              logger.warn(
                "failed to load session continuation transcript",
                formatBridgeTaggedErrorForLog(loadedTranscript.error, {
                  requestId: next.requestId,
                  sessionId: next.sessionId,
                }),
              );
            } else if (loadedTranscript.value) {
              applyDecodedTranscript(loadedTranscript.value);
            }
            if (seededStoredMessages.length > 0) {
              const materialized = await materializeStoredMessagesV1({
                messages: seededStoredMessages,
                blobStore: params.blobStore,
                identityProjection: storedMessageIdentity,
              });
              materialized.match({
                ok: (messages) => {
                  seededSessionMessages = messages;
                },
                err: (error) => {
                  logger.warn(
                    "failed to materialize session continuation transcript",
                    formatBridgeTaggedErrorForLog(error, {
                      requestId: next.requestId,
                      sessionId: next.sessionId,
                    }),
                  );
                  seededSessionTranscript = null;
                  if (isHeartbeatRun && !isTemporaryMaterializationFailure(error))
                    seededStoredMessages = [];
                },
              });
            }
          }

          if (ownsSessionHistory && !next.recovery) {
            toolAuthority.select(seededState.loadedCatalogIds);
          }

          const fallbackSurfaceForDelegation = trustedFallbackSurface;
          const executionCwd = path.resolve(workflowPolicy?.cwd ?? cwd);
          let currentTurnUserId = next.currentTurnUserId;
          let currentTurnMessageRef = next.currentTurnMessageRef;
          const listSelectedCatalogIds = () => toolAuthority.snapshot();
          const buildModelBinding = async (resolved: ResolvedModelRef) => {
            let capabilityInfo: ModelCapabilityInfo | null = null;
            let bindingCostEstimateStatus: "estimated" | "unavailable" = "unavailable";
            let bindingCostEstimateReason: string | undefined;
            const capability = await captureBusAgentRunnerOperation(
              "model capability resolution",
              () => waitForPreAgent(modelCapability.resolve(resolved.spec)),
            );
            if (capability.isErr()) {
              if (capability.error.failureKind === "pre-agent-cancelled") {
                return Result.err(capability.error);
              }
              bindingCostEstimateReason = `capability_resolve_failed:${capability.error.message}`;
            } else {
              capabilityInfo = capability.value;
              if (capabilityInfo.cost) {
                bindingCostEstimateStatus = "estimated";
              } else {
                bindingCostEstimateReason = "model_cost_missing";
              }
            }

            const editingToolMode = resolveEditingToolMode({
              provider: resolved.provider,
              modelId: resolved.modelId,
            });
            const {
              anthropicPromptCachingEnabled,
              anthropicPromptCacheTtl,
              providerOptionsForAgent,
              agentSystem,
              experimentalDownload,
            } = prepareCoreProviderBinding({
              resolved,
              reasoningDisplay:
                resolved.reasoningDisplay ??
                workflowPolicy?.resolvedModelRequest.reasoningDisplay ??
                cfg.agent.reasoningDisplay,
              systemPrompt: buildSystemPrompt(resolved),
              sessionId,
              anthropicPromptCacheTtl: isHeartbeatRun ? "1h" : "5m",
              blobStore: params.blobStore,
            });
            const resourceProviderTarget = resolveStoredResourceProviderTarget({
              provider: resolved.provider,
              capability: capabilityInfo,
            });
            const level1RequestContext = {
              requestId: next.requestId,
              ...(next.requestDeliveryId ? { requestDeliveryId: next.requestDeliveryId } : {}),
              sessionId: next.sessionId,
              requestClient: next.requestClient,
              subagentDepth: subagentMeta.depth,
              subagentProfile: runProfile,
              safetyMode,
              ...(trustedFallbackSurface
                ? {
                    requestInitiator: {
                      platform: trustedFallbackSurface.platform,
                      userId: trustedFallbackSurface.userId,
                    },
                    requestInitiatorSessionId: trustedFallbackSurface.sessionId,
                  }
                : {}),
              ...(next.requestClient === "native" && next.authenticatedOrigin
                ? {
                    requestInitiator: {
                      platform: "native" as const,
                      userId: next.authenticatedOrigin.userId,
                    },
                    requestInitiatorSessionId: next.sessionId,
                    serverOwnedRequest: next.verifiedIngress === true,
                  }
                : {}),
              currentTurnUserId,
              currentTurnMessageRef,
              metadata: {
                controlCapability: controlCapability ?? undefined,
                heartbeat: heartbeatAuthority,
                readFileDirectImageSupported: resourceProviderTarget.supportsImage,
                readFileDirectPdfSupported: resourceProviderTarget.supportsPdf,
                ...(resourceProviderTarget.supportsAudio
                  ? { readFileDirectAudioSupported: true }
                  : {}),
                ...(resourceProviderTarget.supportsVideo
                  ? { readFileDirectVideoSupported: true }
                  : {}),
                onActivity: (source: "tool" | "subagent") => markRunActivity(source),
                onSubagentDelegate:
                  workflowSubagentDispatcher &&
                  liveParentSession &&
                  (fallbackSurfaceForDelegation || heartbeatAuthority)
                    ? async (registration: SubagentDelegationRegistration) =>
                        await workflowSubagentDispatcher.delegate({
                          ...registration,
                          projectRoot: executionCwd,
                          fallbackSurface: fallbackSurfaceForDelegation,
                        })
                    : undefined,
              },
            };
            const toolsetResult = await waitForPreAgent(
              params.pluginManager
                .buildLevel1ToolsetResult({
                  cwd: executionCwd,
                  runProfile,
                  editingToolMode:
                    runProfile !== "primary" &&
                    !resolveSubagentPermissionProfile(cfg, runProfile).workspaceWrites
                      ? "none"
                      : editingToolMode,
                  subagentDepth: subagentMeta.depth,
                  subagentConfig: {
                    enabled: subagents.enabled,
                    idleTimeoutMs: deriveSubagentIdleTimeoutMs(cfg.agent.idleTimeoutMs),
                    maxDepth: subagents.maxDepth,
                  },
                  requestContext: level1RequestContext,
                  onMcpImageMaterialized: (reference) => mcpImages.remember(reference),
                  onSelectCatalogIds: (catalogIds) => toolAuthority.select(catalogIds),
                  reportToolStatus: (update) => {
                    void publishAuxiliaryOutput("failed to publish tool status", () =>
                      outputPublisher.publishToolCall(update),
                    );
                  },
                })
                .then(retainLevel1Toolset),
            );
            return toolsetResult.map((toolset) => {
              level1RequestContext.currentTurnUserId = currentTurnUserId;
              level1RequestContext.currentTurnMessageRef = currentTurnMessageRef;
              return {
                resolved,
                capabilityInfo,
                costEstimateStatus: bindingCostEstimateStatus,
                costEstimateReason: bindingCostEstimateReason,
                editingToolMode,
                anthropicPromptCachingEnabled,
                anthropicPromptCacheTtl,
                providerOptionsForAgent,
                agentSystem: toolset.mcpDiagnostics
                  ? `${agentSystem}\n\n${toolset.mcpDiagnostics}`
                  : agentSystem,
                experimentalDownload,
                toolset,
                requestContext: level1RequestContext,
                activeToolNames: selectedLevel1ToolNames(toolset, listSelectedCatalogIds()),
              };
            });
          };
          type BuildModelBindingResult = Awaited<ReturnType<typeof buildModelBinding>>;
          type BuiltModelBinding =
            BuildModelBindingResult extends ResultType<infer T, unknown> ? T : never;
          type BuildModelBindingError =
            BuildModelBindingResult extends ResultType<unknown, infer E> ? E : never;

          const initialBinding: ResultType<BuiltModelBinding, BuildModelBindingError> =
            await waitForPreAgent(buildModelBinding(initialResolvedModel));
          let activeBinding = unwrapOrSignalHostFailure(initialBinding);
          // A complete lineage always has messages, so an empty projection degrades it to fresh-only.
          const projectLineageMessages = (messages: readonly ModelMessage[]): StoredMessageV1[] =>
            storedMessageIdentity.project(messages).unwrapOr([]);
          const materializeForBinding = async (
            storedMessages: readonly StoredMessageV1[],
            binding: BuiltModelBinding,
            imageReferences?: readonly McpImageCheckpointReference[],
            resourceTarget?: Parameters<typeof materializeStoredMessagesV1>[0]["resourceTarget"],
          ): Promise<ModelMessage[]> => {
            const materialize = () =>
              materializeMcpImageCheckpoint({
                imageRegistry: mcpImages,
                mcpImages: imageReferences,
                messages: storedMessages,
                blobStore: params.blobStore,
                identityProjection: storedMessageIdentity,
                resourceAccess:
                  next.requestClient === "native"
                    ? params.nativeResourceAccess?.({
                        requestId: next.requestId,
                        requestDeliveryId: next.requestDeliveryId ?? "",
                        sessionId: next.sessionId,
                        raw: next.raw,
                      })
                    : params.resourceAccess,
                resourceTarget:
                  resourceTarget ??
                  resolveStoredResourceProviderTarget({
                    provider: binding.resolved.provider,
                    capability: binding.capabilityInfo,
                  }),
              });
            const materialized = await retryTemporary(storageRetries.fork(), materialize, (error) =>
              isTemporaryMaterializationFailure(error) ? 0 : null,
            );
            return unwrapOrSignalHostFailure(materialized);
          };
          next.messages = await materializeForBinding(next.storedMessages, activeBinding);
          if (next.recovery && next.storedRecoveryCheckpoint) {
            next.recovery.checkpointMessages = await materializeForBinding(
              next.storedRecoveryCheckpoint,
              activeBinding,
              next.recoveryMcpImages,
            );
          }
          if (seededStoredMessages.length > 0) {
            seededSessionMessages = await materializeForBinding(
              seededStoredMessages,
              activeBinding,
            );
          }
          if (state.activeRun) {
            state.activeRun.materializeStoredMessages = (messages) =>
              materializeForBinding(messages, activeBinding);
          }
          modelCapabilityInfo = activeBinding.capabilityInfo;
          costEstimateStatus = activeBinding.costEstimateStatus;
          costEstimateReason = activeBinding.costEstimateReason;

          logger.info(
            "agent run starting",
            formatBridgeLogContext({
              requestId: next.requestId,
              runProfile,
              safetyMode,
              model: activeBinding.resolved.spec,
              isRecoveryResume: Boolean(next.recovery),
            }),
          );

          let agent: AiSdkPiAgent<ToolSet> | null = null;
          let activeModelIndex = 0;
          let didSwitchModel = false;
          const advanceModel = async () => {
            if (!agent) {
              return signalBusAgentRunnerHostFailure(
                new Error("Model fallback started before the agent was ready"),
              );
            }
            const nextFallback = selectNextNativeModelFallback({
              plan: modelPlan,
              activeIndex: activeModelIndex,
              onSkipClaudeCode: (candidate, index) => {
                logger.warn("skipping claude-code model fallback for native agent run", {
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                  modelSpec: candidate.spec,
                  fallbackIndex: index,
                });
              },
            });
            if (!nextFallback) return { ok: false as const, reason: "model fallback exhausted" };

            const builtNextBinding: ResultType<BuiltModelBinding, BuildModelBindingError> =
              await buildModelBinding(nextFallback.candidate);
            const nextBinding = unwrapOrSignalHostFailure(builtNextBinding);
            const storedCanonicalMessages = unwrapOrSignalHostFailure(
              storedMessageIdentity.project(agent.state.messages),
            );
            const reboundMessages = await materializeForBinding(
              storedCanonicalMessages,
              nextBinding,
            );
            agent.replaceMessages(reboundMessages);
            agent.setModel(
              nextBinding.resolved.model,
              nextBinding.providerOptionsForAgent,
              nextBinding.resolved.spec,
              nextBinding.resolved.reasoning,
            );
            agent.setSystem(nextBinding.agentSystem);
            agent.setTools(nextBinding.toolset.tools);
            agent.setActiveTools(nextBinding.activeToolNames);
            agent.setExperimentalDownload(nextBinding.experimentalDownload);
            agent.setGenericOutputNormalizerBypassTools(
              nextBinding.toolset.genericOutputNormalizerBypassTools,
            );
            agent.setAggregateOutputBudgetExemptTools(
              nextBinding.toolset.aggregateOutputBudgetExemptTools,
            );

            nativeOutput?.model(nextBinding.resolved.spec, nextBinding.resolved.reasoning);
            activeBinding = nextBinding;
            setCurrentTurnContext(currentTurnUserId, currentTurnMessageRef);
            activeModelIndex = nextFallback.index;
            didSwitchModel = true;
            telemetryDidSwitchModel = true;
            modelCapabilityInfo = nextBinding.capabilityInfo;
            costEstimateStatus = nextBinding.costEstimateStatus;
            costEstimateReason = nextBinding.costEstimateReason;
            resolvedModelLabel = nextBinding.resolved.modelId;
            resolvedModelId = nextBinding.resolved.modelId;
            resolvedProviderName = nextBinding.resolved.provider;
            resolvedModelSpec = nextBinding.resolved.spec;
            resolvedProviderFamily = classifyHistoryProviderFamily({
              type: nextBinding.resolved.provider,
            });
            if (state.activeRun) {
              state.activeRun.resolvedModelSpec = nextBinding.resolved.spec;
              state.activeRun.resolvedReasoning = nextBinding.resolved.reasoning;
              state.activeRun.resolvedProviderFamily = resolvedProviderFamily;
            }
            return { ok: true as const, modelSpec: nextBinding.resolved.spec };
          };
          const hasNativeModelFallback = supportsCoreModelFallback(
            activeBinding.resolved,
            modelPlan.fallbacks.length,
          );
          const transientRetryController = createTransientModelRetryController({
            retry: cfg.agent.retry,
            logger,
            requestId: headers.request_id,
            sessionId: headers.session_id,
            modelSpec: activeBinding.resolved.spec,
            ...(hasNativeModelFallback ? { advanceModel } : {}),
          });
          const retryWithRepairedThinking = (
            projectedError: ReturnType<typeof projectBusAgentRunnerError>,
            errorContext: Parameters<
              NonNullable<Parameters<typeof attachAutoCompaction>[1]["baseTurnErrorHandler"]>
            >[1],
          ): boolean => {
            if (
              !agent ||
              recoveredAnthropicThinking ||
              !errorContext.retrySafety.canRetry ||
              errorContext.phase !== "model-call" ||
              errorContext.abortSignal?.aborted
            )
              return false;
            const repaired = recoverAnthropicThinking({
              provider: activeBinding.resolved.provider,
              error: projectedError.details,
              messages: agent.state.messages,
            });
            if (!repaired) return false;
            const repairedResponseStartIndex = projectAssistantTextHistory(
              agent.state.messages.slice(0, responseStartIndex),
            ).length;
            const replacement = agent.replaceMessages(repaired, {
              preserveRecoveryCheckpoint: true,
            });
            if (replacement.isErr()) return false;
            responseStartIndex = repairedResponseStartIndex;
            recoveredAnthropicThinking = true;
            if (state.activeRun) state.activeRun.anthropicThinkingRepaired = true;
            repairedCheckpointPending = true;
            logger.warn("Anthropic thinking prefix mismatch; retrying without retained thinking", {
              requestId: headers.request_id,
              sessionId: headers.session_id,
            });
            return true;
          };
          const modelMediaFilter = createModelMediaFilter();
          const modelViewMediaTarget = () =>
            resolveModelViewMediaTarget({
              provider: activeBinding.resolved.provider,
              capability: activeBinding.capabilityInfo,
            });
          let overflowCompactionTried = false;
          const retryWithoutOldestMedia = <ErrorCause>(
            error: ErrorCause,
            projectedError: ReturnType<typeof projectBusAgentRunnerError>,
            errorContext: Parameters<
              NonNullable<Parameters<typeof attachAutoCompaction>[1]["baseTurnErrorHandler"]>
            >[1],
          ): boolean => {
            if (
              !agent ||
              !errorContext.retrySafety.canRetry ||
              errorContext.abortSignal?.aborted ||
              (errorContext.phase !== "model-call" && !(error instanceof NewestMessageTooLarge))
            )
              return false;
            const tooLarge =
              projectedError.details?.statusCode === 413 ||
              (overflowCompactionTried && isLikelyContextOverflowError(error));
            if (!tooLarge) return false;
            const recorded = modelMediaFilter.recordTooLarge({
              details: projectedError.details,
              messages: agent.state.messages,
              target: modelViewMediaTarget(),
            });
            if (!recorded) return false;
            logger.warn(
              "request is too large; retrying without its oldest attachments",
              formatBridgeLogContext({
                requestId: headers.request_id,
                sessionId: headers.session_id,
                modelSpec: activeBinding.resolved.spec,
              }),
            );
            return true;
          };
          const retryWithoutRejectedMedia = <ErrorCause>(
            error: ErrorCause,
            projectedError: ReturnType<typeof projectBusAgentRunnerError>,
            errorContext: Parameters<
              NonNullable<Parameters<typeof attachAutoCompaction>[1]["baseTurnErrorHandler"]>
            >[1],
          ): boolean => {
            if (
              !agent ||
              !errorContext.retrySafety.canRetry ||
              errorContext.phase !== "model-call" ||
              errorContext.abortSignal?.aborted
            )
              return false;
            const recorded = modelMediaFilter.recordRejection({
              error,
              details: projectedError.details,
              messages: agent.state.messages,
            });
            if (!recorded) return false;
            logger.warn(
              "provider rejected input attachments; retrying without them",
              formatBridgeLogContext({
                requestId: headers.request_id,
                sessionId: headers.session_id,
                modelSpec: activeBinding.resolved.spec,
              }),
            );
            return true;
          };
          const turnErrorHandler = async <ErrorCause>(
            error: ErrorCause,
            errorContext: Parameters<
              NonNullable<Parameters<typeof attachAutoCompaction>[1]["baseTurnErrorHandler"]>
            >[1],
          ) => {
            if (wakeExpired || mergedWakeExpired || interactiveHasExpired()) return "fail" as const;
            const projectedError = projectBusAgentRunnerError(error, "Model turn failed");
            if (retryWithRepairedThinking(projectedError, errorContext)) return "retry" as const;
            const transientDecision = await transientRetryController.handler(error, errorContext);
            if (transientDecision === "retry") return "retry" as const;
            if (
              agentComposition.recoverProtocolFailure(
                new Error(projectedError.message),
                errorContext,
              )
            )
              return "retry" as const;
            if (
              retryWithoutOldestMedia(error, projectedError, errorContext) ||
              retryWithoutRejectedMedia(error, projectedError, errorContext)
            )
              return "retry" as const;
            return "fail" as const;
          };
          const claudeComposition = await createCoreClaudeComposition({
            cfg,
            runProfile,
            safetyMode,
            next,
            activeBinding,
            executionCwd,
            stableNamedContinuation,
            workflowPolicy,
            workspaceSystemPrompt,
            additionalSessionPrompts,
            skillsSection,
            subagentMeta,
            seededSessionTranscript,
            seededSessionMessages,
            getCurrentTurnMessages: () => initialMessages,
            getLineage: () => state.activeRun?.corePrimaryLineage ?? next.corePrimaryLineage,
            projectCanonicalStoredMessages: (messages) => storedMessageIdentity.project(messages),
            transcriptStore: params.transcriptStore,
            materializeClaudeCodeRun: params.materializeClaudeCodeRun,
            getAgent: () => activeAgent,
            waitForPreAgent,
          });
          claudeCodeRun = claudeComposition.run;
          coreNamedClaudeRuntime = claudeComposition.namedRuntime;
          corePrimaryClaudeRuntime = claudeComposition.primaryRuntime;

          const agentComposition = createCoreAgentComposition({
            requireCurrentInput,
            diagnosticContext: { requestId: headers.request_id, sessionId: headers.session_id },
            getBinding: () => activeBinding,
            claude: claudeComposition,
            getAgent: () => {
              if (!agent)
                return signalBusAgentRunnerHostFailure(
                  new Error("Agent composition used before construction"),
                );
              return agent;
            },
            runProfile,
            hasNamedContinuation: stableNamedContinuation !== null,
            getLineage: () => state.activeRun?.corePrimaryLineage ?? next.corePrimaryLineage,
            transcriptStore: params.transcriptStore,
            sourceMessages: seededSessionMessages,
            sourceTranscript: seededSessionTranscript,
            sourceProviderState: isHeartbeatRun
              ? seededState.providerState
              : next.nativeHistoryProviderState,
            getCurrentTurnMessages: () => initialMessages,
            onReplayFallback: (error) =>
              logger.warn(
                "OpenAI server compaction replay failed; retrying portable summary",
                formatBridgeLogContext({
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                  modelSpec: activeBinding.resolved.spec,
                  error: error.message,
                }),
              ),
            onUtilityModelFailure: (error) =>
              logger.warn(
                "Claude utility model construction failed; using model fallback",
                formatBridgeTaggedErrorForLog(error, {
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                  modelSpec: activeBinding.resolved.spec,
                  operation: error.operation,
                }),
              ),
          });
          retireProviderForRetry = agentComposition.retireForRetry;
          const agentOptions: AiSdkPiAgentOptions<ToolSet> = agentComposition.configureOptions(
            {
              system: activeBinding.agentSystem,
              model: activeBinding.resolved.model,
              beforeProviderDispatch: (messages) => {
                requireCurrentInput();
                return disruptions.initialNotices(messages);
              },
              modelSpecifier: activeBinding.resolved.spec,
              messages: next.recovery
                ? buildSafeRecoveryCheckpoint(next.recovery.checkpointMessages)
                : seededSessionMessages,
              tools: activeBinding.toolset.tools,
              deferredToolNames: () =>
                activeBinding.toolset.catalog.map((entry) => entry.modelName),
              providerOptions: activeBinding.providerOptionsForAgent,
              reasoning: activeBinding.resolved.reasoning,
              turnErrorHandler,
              recoveryCheckpointHandler: async (messages, canonicalInputIds) => {
                if (scheduled && awaitingFirstResponse) return;
                const activeRun = state.activeRun;
                if (!activeRun || activeRun.requestId !== next.requestId) return;
                enqueueRunCheckpoint(
                  activeRun,
                  messages,
                  canonicalInputIds,
                  storedMessageIdentity,
                  { start: responseStartIndex, compactionCount: completedCompactionCount },
                );
                if (!repairedCheckpointPending) return;
                await flushRunCheckpointWriter(activeRun, false);
                if (
                  params.agentRunJournal &&
                  activeRun.requestDeliveryId &&
                  !activeRun.checkpointWriter.lastCommittedAnthropicThinkingRepaired
                )
                  return signalBusAgentRunnerHostFailure(
                    new Error("Could not persist Anthropic thinking repair before retry"),
                  );
                repairedCheckpointPending = false;
              },
              normalizeToolResultOutput,
              genericOutputNormalizerBypassTools:
                activeBinding.toolset.genericOutputNormalizerBypassTools,
              aggregateOutputBudgetExemptTools:
                activeBinding.toolset.aggregateOutputBudgetExemptTools,
              experimentalDownload: activeBinding.experimentalDownload,
              debug: {
                captureModelViewMessages: env.debug.contextDump.enabled,
              },
            },
            {
              hasModelFallback: hasNativeModelFallback,
              refreshTools: async () => {
                if (!agent)
                  return signalBusAgentRunnerHostFailure(
                    new Error("Tool refresh started before the agent was ready"),
                  );
                await refreshSelectedLevel1Tools({
                  target: agent,
                  toolset: activeBinding.toolset,
                  listSelectedCatalogIds,
                });
              },
            },
          );
          agent = params.createAgent
            ? params.createAgent(agentOptions)
            : new AiSdkPiAgent<ToolSet>(agentOptions);
          agentComposition.initializeTools(agent, activeBinding.toolset);
          activeAgent = agent;

          const setCurrentTurnContext = (
            userId: string | undefined,
            messageRef: MsgRef | undefined,
          ) => {
            currentTurnUserId = userId;
            currentTurnMessageRef = messageRef;
            if (messageRef?.platform === "discord" && messageRef.channelId === headers.session_id)
              admittedDiscordMessageIds.add(messageRef.messageId);
            if (state.activeRun) state.activeRun.currentTurnUserId = userId;
            activeBinding.requestContext.currentTurnUserId = userId;
            activeBinding.requestContext.currentTurnMessageRef = messageRef;
            agent?.setContext(activeBinding.requestContext);
          };
          setCurrentTurnContext(next.currentTurnUserId, next.currentTurnMessageRef);
          if (state.activeRun) state.activeRun.setCurrentTurnContext = setCurrentTurnContext;

          // Better UX in chat surfaces.
          agent.setFollowUpMode("all");
          agent.setSteeringMode("all");

          const prepareModelView = async (
            messages: readonly ModelMessage[],
            transformContext: TransformMessagesContext,
            fullBudget: boolean,
          ): Promise<ModelMessage[]> => {
            const historyPrepared = agentComposition.prepareHistory(
              messages,
              transformContext,
              fullBudget,
            );
            const mediaFiltered = modelMediaFilter.apply(historyPrepared, modelViewMediaTarget());
            const scrubbed = scrubLargeBinaryForModelView(mediaFiltered, {
              maxBytesPerPart: cfg.tools.media.maxInlineBytesPerPart,
              maxBytesTotal: cfg.tools.media.maxInlineBytesTotal,
            });

            if (cfg.tools.historicalResultPruning.enabled) {
              const estimatedPrunedTokens = maybeMarkOldToolOutputsCompacted({
                messages: scrubbed,
                compactedToolCallIds: state.compactedToolCallIds,
                protectTokens: cfg.tools.historicalResultPruning.protectTokens,
                minimumTokens: cfg.tools.historicalResultPruning.minimumTokens,
              });
              if (estimatedPrunedTokens > 0) {
                logger.info(
                  "agent.historical_result_pruned",
                  formatBridgeLogContext({
                    requestId: next.requestId,
                    sessionId: next.sessionId,
                    compactedToolCallCount: state.compactedToolCallIds.size,
                    estimatedPrunedTokens,
                  }),
                );
              }
            }

            const compacted = cfg.tools.historicalResultPruning.enabled
              ? applyToolOutputCompactionView({
                  messages: scrubbed,
                  compactedToolCallIds: state.compactedToolCallIds,
                })
              : scrubbed;

            return next.requestClient === "native"
              ? compacted
              : expandConversationReferencesForModel(compacted, cfg.surface.native.publicUrl);
          };
          const toolPruneTransform: PrepareFullModelView = (messages, transformContext) =>
            prepareModelView(messages, transformContext, false);
          const fullBudgetTransform: PrepareFullModelView = (messages, transformContext) =>
            prepareModelView(messages, transformContext, true);
          // History protocol safety is required even when automatic compaction is disabled.
          agent.setPrepareFullModelView(toolPruneTransform);
          agent.setPrepareFullBudgetView(fullBudgetTransform);

          let autoCompactionSeq = 0;
          let activeAutoCompactionToolCallId: string | null = null;
          const publishAutoCompactionToolStatus = (update: {
            toolCallId: string;
            status: "start" | "end";
            display: string;
            ok?: boolean;
            error?: string;
          }) => {
            const publishOne = async () => {
              await publishAuxiliaryOutput("failed to publish auto-compaction tool status", () =>
                outputPublisher.publishToolCall(update),
              );
            };

            auxiliaryOutputTail = auxiliaryOutputTail.then(publishOne);
          };
          const reportServerCompactionError = <Cause>(cause: Cause): void => {
            const error = projectBusAgentRunnerError(cause, "OpenAI server compaction failed");
            logger.warn(
              "OpenAI server compaction failed; using portable summary",
              formatBridgeLogContext({
                requestId: headers.request_id,
                sessionId: headers.session_id,
                modelSpec: activeBinding.resolved.spec,
                ...error.details,
                error: error.message,
              }),
            );
          };

          unsubscribeCompaction = await waitForPreAgent(
            attachAutoCompaction(agent, {
              model: activeBinding.resolved.spec,
              ...agentComposition.compaction,
              decorateRequestPayload: (messages, context) => {
                requireCurrentInput();
                const decorated = disruptions.decorate(messages);
                return (
                  agentComposition.compaction.decorateRequestPayload?.(decorated, context) ??
                  decorated
                );
              },
              ...(isHeartbeatRun ? { thresholdTokens: HEARTBEAT_COMPACTION_TOKENS } : {}),
              compactOnStart:
                next.requestClient === "native" &&
                parseNativeRequestMetadata(next.raw)?.compact === true,
              modelCapability,
              resolveCurrentModelSpecifier: () =>
                agent.state.modelSpecifier ?? activeBinding.resolved.spec,
              prepareFullModelView: toolPruneTransform,
              prepareFullBudgetView: fullBudgetTransform,
              baseTurnErrorHandler: turnErrorHandler,
              onActivity: () => markRunActivity("model"),
              onServerCompactionError: reportServerCompactionError,
              onUnknownCapability: ({ spec, reason }) => {
                logger.warn("auto-compaction capability unknown; disabling threshold compaction", {
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                  modelSpec: spec,
                  reason,
                });
              },
              onOverflowRecoveryAttempt: ({ spec, attempt, maxAttempts }) => {
                overflowCompactionTried = true;
                logger.info("auto-compaction overflow recovery retry", {
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                  modelSpec: spec,
                  attempt,
                  maxAttempts,
                });
              },
              onOverflowRecoveryExhausted: ({ spec, attempts, maxAttempts }) => {
                logger.warn("auto-compaction overflow recovery exhausted", {
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                  modelSpec: spec,
                  attempts,
                  maxAttempts,
                });
              },
              onCompactionStart: ({
                spec,
                reason,
                messageCountBefore,
                observedInputTokens,
                inputTokenSource,
                estimatedInputTokens,
                budget,
              }) => {
                autoCompactionSeq += 1;
                activeAutoCompactionToolCallId = buildSyntheticToolCallId({
                  prefix: "auto_compaction",
                  seed: `${headers.request_id}:${autoCompactionSeq}`,
                });

                nativeOutput?.compaction({
                  compactionId: activeAutoCompactionToolCallId,
                  state: "start",
                  beforeCount: messageCountBefore,
                });
                publishAutoCompactionToolStatus({
                  toolCallId: activeAutoCompactionToolCallId,
                  status: "start",
                  display: formatAutoCompactionToolDisplay({
                    phase: "start",
                    messageCountBefore,
                  }),
                });

                logger.info("auto-compaction start", {
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                  subagentDepth: subagentMeta.depth,
                  modelSpec: spec,
                  reason,
                  messageCountBefore,
                  observedInputTokens,
                  inputTokenSource,
                  estimatedInputTokens,
                  inputBudget: budget.inputBudget,
                  safeInputBudget: budget.safeInputBudget,
                  reservedOutputTokens: budget.reservedOutputTokens,
                });
              },
              onCompactionEnd: ({
                spec,
                reason,
                messageCountBefore,
                messageCountAfter,
                estimatedInputTokens,
                estimatedInputTokensAfter,
                durationMs,
                status,
                canonicalReplacement,
              }) => {
                const toolCallId =
                  activeAutoCompactionToolCallId ??
                  buildSyntheticToolCallId({
                    prefix: "auto_compaction",
                    seed: `${headers.request_id}:orphan-end`,
                  });
                activeAutoCompactionToolCallId = null;
                nativeOutput?.compaction({
                  compactionId: toolCallId,
                  state: status === "completed" ? "complete" : "failed",
                  beforeCount: messageCountBefore,
                  afterCount: messageCountAfter,
                });

                publishAutoCompactionToolStatus({
                  toolCallId,
                  status: "end",
                  display: formatAutoCompactionToolDisplay({
                    phase: "end",
                    ok: status === "completed",
                    messageCountBefore,
                    messageCountAfter,
                  }),
                  ok: status === "completed",
                  error: status === "completed" ? undefined : "auto compaction failed",
                });

                const payload = {
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                  subagentDepth: subagentMeta.depth,
                  modelSpec: spec,
                  reason,
                  status,
                  durationMs,
                  messageCountBefore,
                  messageCountAfter,
                  estimatedInputTokens,
                  estimatedInputTokensAfter,
                };
                if (status === "completed") {
                  completedCompactionCount += 1;
                  if (canonicalReplacement) {
                    const { originalSuffixStart, replacementSuffixStart } = canonicalReplacement;
                    responseStartIndex =
                      replacementSuffixStart +
                      Math.max(0, responseStartIndex - originalSuffixStart);
                  }
                  if (next.requestClient === "native")
                    params.nativeExecution?.compacted?.(next.requestId, agent.state.messages);
                  if (runProfile === "primary" && next.requestClient === "discord") {
                    const previousLineage =
                      state.activeRun?.corePrimaryLineage ?? next.corePrimaryLineage;
                    const mappedCurrentStart = (() => {
                      if (!canonicalReplacement || !previousLineage) return 0;
                      return mapCorePrimaryCompactionCurrentCanonicalStart({
                        previousCurrentCanonicalStart: previousLineage.currentCanonicalStart,
                        replacement: canonicalReplacement,
                      });
                    })();
                    next.corePrimaryLineage = degradeCorePrimaryLineageForMutation(
                      "compaction-checkpoint-transform",
                      mappedCurrentStart,
                    );
                    if (state.activeRun)
                      state.activeRun.corePrimaryLineage = next.corePrimaryLineage;
                  }
                  logger.info("auto-compaction end", payload);
                  return;
                }
                logger.warn("auto-compaction end", payload);
              },
            }),
          );

          const publishedDeferredCompletionRunIds = new Set<string>();
          let lastBoundaryModelInputMessages: readonly ModelMessage[] = [];
          const drainDeferredCompletions = async (input: {
            modelInputMessages: readonly ModelMessage[];
            abortSignal?: AbortSignal;
          }): Promise<
            ResultType<
              { append: ModelMessage[]; forceNextTurn: boolean },
              BusAgentRunnerOperationFailed
            >
          > => {
            const parentSession = liveParentSession;
            if (!parentSession) {
              return Result.ok({ append: [], forceNextTurn: false });
            }

            const consumedBeforeMaterialization = parentSession
              .listUnreadIdentities()
              .filter((identity) => hasSubagentResult(input.modelInputMessages, identity))
              .map((identity) => identity.runId);
            if (consumedBeforeMaterialization.length > 0) {
              await parentSession.read(consumedBeforeMaterialization);
            }
            if (input.abortSignal?.aborted) {
              return Result.ok({ append: [], forceNextTurn: false });
            }

            const queried = await captureBusAgentRunnerOperation(
              "workflow subagent completion query",
              () => parentSession.listPendingSettledAsync(),
            );
            if (queried.isErr()) {
              logger.warn(
                "workflow subagent completion query failed; delivery remains pending",
                formatBridgeTaggedErrorForLog(queried.error, {
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                }),
              );
              return Result.err(queried.error);
            }

            if (input.abortSignal?.aborted) {
              return Result.ok({ append: [], forceNextTurn: false });
            }

            const completions: WorkflowLiveParentCompletion[] = [];
            for (const result of queried.value) {
              let completion: WorkflowLiveParentCompletion | null = null;
              let materializationError: BusAgentRunnerErrorProjection | undefined;
              if (result.loaded) {
                const normalized = await captureBusAgentRunnerOperation(
                  "workflow subagent completion materialization",
                  () =>
                    normalizeSubagentFinalText({
                      normalize: normalizeToolResultOutput,
                      finalText: result.completion.finalText,
                      toolCallId: buildSubagentResultToolCallId(result.completion.runId),
                    }),
                );
                completion = normalized.match<WorkflowLiveParentCompletion | null>({
                  ok: (finalText) => ({ ...result.completion, finalText }),
                  err: (error) => {
                    materializationError = {
                      message: error.message,
                      details: error.details,
                    };
                    return null;
                  },
                });
              } else {
                materializationError = projectBusAgentRunnerError(
                  result,
                  "Workflow subagent completion load failed",
                );
              }

              if (completion) {
                if (!parentSession.isPending(completion.runId)) continue;
                parentSession.clearMaterializationFailure(completion.runId);
                completions.push(completion);
                continue;
              }

              const identity = result.loaded ? result.completion : result.identity;
              const errorMessage =
                materializationError?.message ??
                "Workflow subagent completion materialization failed";
              const attempts = parentSession.recordMaterializationFailure(
                identity.runId,
                errorMessage,
              );
              logger.warn(
                "workflow subagent completion materialization failed",
                formatBridgeLogContext({
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                  runId: identity.runId,
                  attempts,
                  maxAttempts: SUBAGENT_RESULT_MATERIALIZATION_ATTEMPTS,
                  errorMessage,
                }),
              );
              if (attempts === null || attempts < SUBAGENT_RESULT_MATERIALIZATION_ATTEMPTS)
                continue;
              if (!parentSession.isPending(identity.runId)) continue;

              completions.push({
                ...identity,
                finalText: "",
                detail: `Subagent result unavailable after ${attempts} attempts. Check the child's history before repeating work. ${errorMessage}`,
              });
            }

            const deliverableCompletions = completions.filter((completion) =>
              parentSession.isPending(completion.runId),
            );

            const provisionalPlan = planDeferredSubagentBoundary({
              canonicalMessages: agent.state.messages,
              modelInputMessages: input.modelInputMessages,
              completions: deliverableCompletions,
            });

            for (const completion of deliverableCompletions) {
              if (!parentSession.isPending(completion.runId)) continue;
              if (publishedDeferredCompletionRunIds.has(completion.runId)) continue;
              const published = await captureBusAgentRunnerOperation(
                "workflow subagent completion publish",
                () =>
                  publishNonAgentToolStatus({
                    toolCallId: completion.parentToolCallId,
                    status: "end",
                    display: buildDeferredSubagentDisplay(completion),
                    ok: completion.ok,
                    error: completion.ok
                      ? undefined
                      : (completion.detail ?? `subagent ${completion.status}`),
                  }),
              );
              published.match({
                ok: () => {
                  publishedDeferredCompletionRunIds.add(completion.runId);
                },
                err: (error) => {
                  logger.warn(
                    "workflow subagent completion publish failed",
                    formatBridgeTaggedErrorForLog(error, {
                      runId: completion.runId,
                    }),
                  );
                },
              });
            }

            if (provisionalPlan.consumedRunIds.length > 0 && !input.abortSignal?.aborted) {
              await parentSession.read(provisionalPlan.consumedRunIds);
            }

            const finalPlan = planDeferredSubagentBoundary({
              canonicalMessages: agent.state.messages,
              modelInputMessages: input.modelInputMessages,
              completions: deliverableCompletions.filter((completion) =>
                parentSession.isPending(completion.runId),
              ),
            });

            return Result.ok({
              append: finalPlan.append,
              forceNextTurn: finalPlan.forceNextTurn,
            });
          };
          /** Ending the request would stop its await jobs even though their state is unknown. */
          const deferJobLookup = (error: Error): never => {
            if (cancelledByRequestId.has(next.requestId))
              return signalBusAgentRunnerHostFailure(new PreAgentRunCancelledError());
            // The turn checkpoint can still end at the tool call when the boundary already has its result.
            const run = state.activeRun;
            if (run?.started && agent.state.messages.at(-1)?.role === "tool")
              enqueueRunCheckpoint(run, agent.getRecoverableMessages(), [], storedMessageIdentity, {
                start: responseStartIndex,
                compactionCount: completedCompactionCount,
              });
            resultUnstored = true;
            return signalBusAgentRunnerHostFailure(error);
          };
          /** `unsentMessages` reach the model with its next input. */
          const drainJobEvents = async (
            modelInputMessages: readonly ModelMessage[],
            unsentMessages: readonly ModelMessage[] = [],
          ): Promise<{ append: ModelMessage[]; forceNextTurn: boolean }> => {
            const jobs = params.jobs;
            if (!jobs || !hasPendingJobEvents()) {
              return { append: [], forceNextTurn: false };
            }
            const pending = await retryTemporary(
              storageRetries.fork(),
              async () => {
                const events = await jobs.pendingEvents(next.sessionId, jobEventReader);
                return events
                  ? Result.ok(events)
                  : Result.err(new Error("Could not read pending background job results"));
              },
              () => 0,
            );
            if (pending.isErr()) return deferJobLookup(pending.error);
            const plan = planJobEventBoundary({
              canonicalMessages: unsentMessages,
              modelInputMessages,
              events: pending.value,
            });
            news.readJobEvents(plan.consumedJobIds);
            return { append: plan.append, forceNextTurn: plan.forceNextTurn };
          };
          let pendingSilentTurnStartIndex: number | null = null;
          const removePendingSilentTurn = () => {
            if (pendingSilentTurnStartIndex === null) return;
            const startIndex = pendingSilentTurnStartIndex;
            pendingSilentTurnStartIndex = null;
            const hasAssistantMessage = agent.state.messages
              .slice(startIndex)
              .some((message) => message.role === "assistant");
            if (!hasAssistantMessage) return;

            const messages = removeSilentAssistantTurnMessages({
              messages: agent.state.messages,
              startIndex,
              messageCount: agent.state.messages.length - startIndex,
            });
            agent.replaceMessages(messages);
          };

          const recordSkipDecision = (
            inputMessages: readonly ModelMessage[],
            decision: NonNullable<ReturnType<typeof completedSkipReply>>,
          ) => {
            if (runProfile !== "primary" || next.requestClient !== "discord") return;
            const saved = saveDiscordSkip({
              messages: inputMessages,
              requestId: headers.request_id,
              channelId: headers.session_id,
              admittedMessageIds: admittedDiscordMessageIds,
              store: params.transcriptStore,
              decision,
            });
            if (saved?.isErr()) return signalBusAgentRunnerHostFailure(saved.error);
          };
          agent.setTurnBoundaryHandler(async (context) => {
            removePendingSilentTurn();
            skippedReply = turnHasSkipReplyCall
              ? completedSkipReply(agent.state.messages)
              : undefined;
            if (skippedReply) recordSkipDecision(context.modelInputMessages, skippedReply);

            lastBoundaryModelInputMessages = context.modelInputMessages;
            const drained = await drainDeferredCompletions({
              modelInputMessages: context.modelInputMessages,
              abortSignal: context.abortSignal,
            });
            const decision = drained.unwrapOr({ append: [], forceNextTurn: false });
            // A summary of the history can have replaced an event, which the model then has not read.
            const jobEvents = await drainJobEvents(context.modelInputMessages);
            const answers = questionContinuation.drain(
              deferredQuestions(),
              context.modelInputMessages,
            );
            return {
              endAfterTools: Boolean(skippedReply),
              append: [...decision.append, ...jobEvents.append, ...answers],
              forceNextTurn:
                decision.forceNextTurn || jobEvents.forceNextTurn || answers.length > 0,
            };
          });

          state.agent = agent;

          let finalText = recoveredReply?.text ?? next.recovery?.partialText ?? "";
          let stableFinalText = finalText;
          let stablePartialText = state.activeRun?.partialText ?? "";
          let attemptStartPhase: ReturnType<typeof openAIMessagePhase>;
          let attemptStartFinalText = stableFinalText;
          let attemptStartPartialText = stablePartialText;
          const currentTurnToolCallIds = new Set<string>();
          let turnTextStartIndex = finalText.length;
          let turnPartialTextStartIndex = stablePartialText.length;
          let pendingNoReplyTurnText = "";
          let pendingNoReplyTurnOutputs: Array<{
            partId: string;
            delta: string;
            phase?: ReturnType<typeof openAIMessagePhase>;
            phaseBoundaryPrefixChars: number;
          }> = [];
          let bufferNoReplyTurnText = true;
          let turnHasSkipReplyCall = false;
          let skippedReply: ReturnType<typeof completedSkipReply>;
          /** Set when the checkpoint of a restarted run holds its reply, or its decision not to reply. */
          let settledReplyStart: number | undefined;
          let lastCompletedTurnWasSilent = false;
          let turnFinalAnswerText = "";
          let turnHasFinalAnswerPhase = false;
          let lastCompletedTurnFinalAnswerText = recoveredReply
            ? finalAnswerOf(next.recovery?.checkpointMessages.at(-1))
            : undefined;
          let currentTextPhase: ReturnType<typeof openAIMessagePhase>;
          let retainedTextPhase: ReturnType<typeof openAIMessagePhase> = recoveredTextPhase(next);
          const publishTextReset = (text: string): void => {
            void publishAuxiliaryOutput("failed to take back text of an answer", () =>
              outputPublisher.publishTextReset({
                text,
                ...(retainedTextPhase === undefined ? {} : { phase: retainedTextPhase }),
              }),
            );
          };
          const publishSkipPreviewReset = async (): Promise<void> => {
            if (next.requestClient !== "discord") return;
            await outputPublisher.publishTextReset({
              text: stablePartialText,
              phase: retainedTextPhase,
              discardPreview: true,
            });
          };
          const restoreCheckpointSkip = async (checkpoint: readonly ModelMessage[]) => {
            const decision = completedSkipReply(checkpoint);
            if (!decision) return;
            recordSkipDecision(checkpoint, decision);
            await publishSkipPreviewReset();
            return decision;
          };
          const retractSkipPreview = () => {
            if (
              nativeOutput &&
              (finalText !== attemptStartFinalText || nativeOutput.hasPendingText())
            )
              nativeOutput.reset(crypto.randomUUID(), nativeStepId(), true);
            finalText = stableFinalText = attemptStartFinalText;
            stablePartialText = attemptStartPartialText;
            if (state.activeRun?.requestId === next.requestId)
              state.activeRun.partialText = stablePartialText;
            lastCompletedTurnFinalAnswerText = undefined;
            retainedTextPhase = attemptStartPhase;
            turnTextStartIndex = finalText.length;
            turnPartialTextStartIndex = stablePartialText.length;
            pendingNoReplyTurnText = "";
            pendingNoReplyTurnOutputs = [];
            void publishAuxiliaryOutput(
              "failed to take back the preview of a skipped reply",
              publishSkipPreviewReset,
            );
          };
          const finishSkipReplyCall = (
            event: Extract<AiSdkPiAgentEvent<ToolSet>, { type: "tool_execution_end" }>,
          ) => {
            const accepted = !event.isError && acceptedSkipReplyOutput(event.output);
            const context = {
              requestId: headers.request_id,
              sessionId: headers.session_id,
              toolCallId: event.toolCallId,
              reason: decodeSkipReplyReason(event),
            };
            if (accepted) {
              logger.info("reply skipped", formatBridgeLogContext(context));
              retractSkipPreview();
              return;
            }
            logger.warn(
              "skip_reply rejected",
              formatBridgeLogContext({
                ...context,
                resultPreview: formatToolLogPreview({
                  toolName: event.toolName,
                  event,
                  field: "result",
                }),
              }),
            );
          };
          const assistantTextPhaseByPartId = new Map<
            string,
            NonNullable<ReturnType<typeof openAIMessagePhase>>
          >();
          const assistantTextPartBoundaryState = createAssistantTextPartBoundaryState(
            next.recovery?.partialText,
          );
          const appendPendingNoReplyOutput = (
            partId: string,
            delta: string,
            phase: ReturnType<typeof openAIMessagePhase>,
            phaseBoundaryPrefixChars: number,
          ): void => {
            const previous = pendingNoReplyTurnOutputs.at(-1);
            if (
              previous !== undefined &&
              previous.partId === partId &&
              previous.phase === phase &&
              phaseBoundaryPrefixChars === 0
            ) {
              previous.delta += delta;
              return;
            }
            pendingNoReplyTurnOutputs.push({
              partId,
              delta,
              phase,
              phaseBoundaryPrefixChars,
            });
          };
          const publishPendingNoReplyOutputs = (): void => {
            for (const output of pendingNoReplyTurnOutputs) {
              nativeOutput?.textStart({
                partId: output.partId,
                stepId: nativeStepId(),
                phase: output.phase,
              });
              nativeOutput?.textDelta(
                output.partId,
                output.delta.slice(output.phaseBoundaryPrefixChars),
              );
              nativeHasText = true;
              outputPublisher.publishText(
                output.delta,
                output.phase,
                output.phaseBoundaryPrefixChars,
              );
            }
            pendingNoReplyTurnOutputs = [];
          };
          const reasoningChunkState = createReasoningChunkState();
          let retryAttemptHadReasoning = false;

          const toolStartMs = new Map<string, number>();

          const contextDumpEnabled = env.debug.contextDump.enabled;
          const contextDumpDir = env.debug.contextDump.dir;
          let turnEndCount = 0;

          const dumpContextAfterTurn = async (
            event: Extract<AiSdkPiAgentEvent<ToolSet>, { type: "turn_end" }>,
          ) => {
            if (!contextDumpEnabled) return;

            const tsMs = Date.now();
            const safeSessionId = sanitizeFilenameToken(headers.session_id);
            const safeRequestId = sanitizeFilenameToken(headers.request_id);
            const fileName = `${safeSessionId}-${safeRequestId}-${tsMs}.json`;
            const filePath = path.join(contextDumpDir, fileName);

            const modelView = agent.state.debug?.lastModelViewMessages;
            const modelViewTurn = agent.state.debug?.lastModelViewTurn;

            const payload = {
              meta: {
                tsMs,
                ts: new Date(tsMs).toISOString(),
                sessionId: headers.session_id,
                requestId: headers.request_id,
                requestClient: headers.request_client,
                runProfile,
                subagentDepth: subagentMeta.depth,
                modelSpec: activeBinding.resolved.spec,
                modelId: activeBinding.resolved.modelId,
                turnEndIndex: turnEndCount,
                modelViewTurn,
              },
              system: agent.state.system,
              providerOptions: agent.state.providerOptions,
              reasoning: agent.state.reasoning,
              tools: {
                names: Object.keys(agent.state.tools ?? {}),
              },
              usage: {
                lastTurn: event.usage,
                lastTurnTotal: event.totalUsage,
              },
              transcript: {
                messages: agent.state.messages,
              },
              modelViewMessagesForTurn: modelView,
            };

            const dumped = await captureBusAgentRunnerOperation("context dump write", async () => {
              await fs.mkdir(contextDumpDir, { recursive: true });
              await fs.writeFile(filePath, debugJsonStringify(payload), "utf8");
            });
            dumped.match({
              ok: () => {
                logger.debug("context dump wrote", {
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                  filePath,
                });
              },
              err: (error) => {
                logger.warn(
                  "context dump failed",
                  formatBridgeTaggedErrorForLog(error, {
                    requestId: headers.request_id,
                    sessionId: headers.session_id,
                    filePath,
                  }),
                );
              },
            });
          };

          const estimateUsageCostUsd = (
            usage: LanguageModelUsage | undefined,
          ): number | undefined => {
            if (!usage || !modelCapabilityInfo?.cost) return undefined;
            return modelCapability.estimateCostUsd(modelCapabilityInfo, usage);
          };

          let awaitingResponse = false;
          unsubscribe = agent.subscribe((event: AiSdkPiAgentEvent<ToolSet>) => {
            if (event.type === "model_request_sent") requireCurrentInput();
            if (interactiveHasExpired()) {
              if (event.type !== "agent_end" && event.type !== "turn_abort") agent.abort();
              return;
            }
            if (event.type === "turn_end") {
              if (state.activeRun) disruptions.observeClock(state.activeRun.lastProgressAt);
              disruptions.consumed();
            }
            if (
              state.activeRun &&
              (event.type === "turn_end" ||
                (event.type === "tool_execution_end" && event.outcome === "success"))
            ) {
              state.activeRun.lastProgressAt = Date.now();
            }
            markRunActivity(
              event.type === "tool_execution_start" ||
                event.type === "tool_execution_update" ||
                event.type === "tool_execution_end"
                ? "tool"
                : "model",
            );

            if (event.type === "agent_end") {
              runStats.totalUsage = event.totalUsage;
              if (isTelemetryUsageCaptureActive()) {
                Result.try({
                  try: () => {
                    telemetryAccumulatedUsage = sumLanguageModelUsage(
                      telemetryAccumulatedUsage,
                      event.totalUsage,
                    );
                  },
                  catch: () => undefined,
                });
              }
              runStats.finalMessages = event.messages;
            }

            if (event.type === "inputs_applied" && state.activeRun?.requestId === next.requestId) {
              const run = state.activeRun;
              for (const inputId of event.inputIds) {
                const entry = run.queuedControlEntries.get(inputId);
                if (!entry) continue;
                nativeOutput?.input(userInputText(entry.messages));
                run.queuedControlEntries.delete(inputId);
                if (!event.read) run.unreadControls = [...run.unreadControls, entry];
              }
            }

            if (event.type === "turn_start") {
              params.toolResultArtifacts?.startStep(next.requestId);
              runWait.resume();
              runSpeed.resume();
              turnHasSkipReplyCall = false;
              skippedReply = undefined;
              if (state.activeRun) state.activeRun.finishedReply = undefined;
              nativeStep += 1;
              attemptStartPhase = retainedTextPhase;
              attemptStartFinalText = stableFinalText;
              attemptStartPartialText = stablePartialText;
              currentTurnToolCallIds.clear();
            }

            if (event.type === "model_request_sent") {
              awaitingResponse = true;
              disruptions.requestSent();
              runSpeed.requestSent();
              const run = state.activeRun;
              if (run?.requestId === next.requestId) {
                if (!awaitingFirstResponse || !hasWakeDeadline(next))
                  run.unreadControls = run.unreadControls.filter(isScheduledControl);
                run.unreadJoinedDeliveryIds = new Set();
              }
            }
            if (event.type === "turn_abort") awaitingResponse = false;
            const modelOutput =
              event.type === "message_update" ||
              ((event.type === "message_start" || event.type === "message_end") &&
                event.message.role === "assistant");
            // Submission can be rejected unread, including a 429 or a WebSocket size limit.
            // Keep deadlines and input ownership across retries until the model responds.
            if (awaitingResponse && (modelOutput || event.type === "turn_end")) {
              awaitingResponse = false;
              awaitingFirstResponse = false;
              if (state.activeRun?.requestId === next.requestId)
                state.activeRun.unreadControls = [];
            }
            if (modelOutput) runSpeed.modelOutput();
            if (event.type === "tool_execution_start") runSpeed.toolStarted(event.toolCallId);
            if (event.type === "tool_execution_end") runSpeed.toolEnded(event.toolCallId);

            if (event.type === "messages_reset") {
              removePendingSilentTurn();
            }

            if (event.type === "turn_end") {
              transientRetryController.reset();
              overflowCompactionTried = false;
              retryAttemptHadReasoning = false;
              const turnText = finalText.slice(turnTextStartIndex);
              const turnDeliveryText = turnHasFinalAnswerPhase ? turnFinalAnswerText : turnText;
              const silentTurn = resolveReplyDeliveryFromFinalText(turnDeliveryText) === "skip";
              lastCompletedTurnWasSilent = silentTurn;
              const replyText = finalText || lastAssistantText(agent.state.messages);
              if (state.activeRun && event.finishReason === "stop" && !silentTurn && replyText)
                state.activeRun.finishedReply = { start: responseStartIndex, text: replyText };
              lastCompletedTurnFinalAnswerText = turnHasFinalAnswerPhase
                ? turnFinalAnswerText
                : undefined;
              if (silentTurn) {
                nativeOutput?.reset(crypto.randomUUID(), nativeStepId());
                finalText = finalText.slice(0, turnTextStartIndex);
                if (state.activeRun?.requestId === next.requestId) {
                  state.activeRun.partialText = state.activeRun.partialText.slice(
                    0,
                    turnPartialTextStartIndex,
                  );
                }
                publishTextReset(
                  state.activeRun?.requestId === next.requestId
                    ? state.activeRun.partialText
                    : finalText,
                );
                pendingSilentTurnStartIndex =
                  agent.state.messages.length - event.newMessages.length;
              } else if (bufferNoReplyTurnText && pendingNoReplyTurnText.length > 0) {
                if (state.activeRun?.requestId === next.requestId) {
                  state.activeRun.partialText += pendingNoReplyTurnText;
                }
                publishPendingNoReplyOutputs();
              }
              if (!silentTurn) retainedTextPhase = currentTextPhase ?? retainedTextPhase;
              const nativeFinishReason =
                event.finishReason === "stop" ||
                event.finishReason === "tool-calls" ||
                event.finishReason === "length"
                  ? event.finishReason
                  : "error";
              nativeOutput?.stepEnd(nativeFinishReason);

              pendingNoReplyTurnText = "";
              pendingNoReplyTurnOutputs = [];
              bufferNoReplyTurnText = true;
              turnFinalAnswerText = "";
              turnHasFinalAnswerPhase = false;
              currentTextPhase = undefined;
              assistantTextPhaseByPartId.clear();
              turnTextStartIndex = finalText.length;
              turnPartialTextStartIndex = state.activeRun?.partialText.length ?? 0;
              stableFinalText = finalText;
              stablePartialText = state.activeRun?.partialText ?? stablePartialText;

              turnEndCount++;
              telemetryTurns += 1;
              runStats.lastTurnFinishReason = event.finishReason;
              runSpeed.turnEnded();

              const roundEstimatedCostUsd = estimateUsageCostUsd(event.usage);
              if (roundEstimatedCostUsd !== undefined) {
                roundEstimatedCostUsdTotal =
                  (roundEstimatedCostUsdTotal ?? 0) + roundEstimatedCostUsd;
                roundEstimatedCostCount += 1;
              }

              logger.debug(
                "agent.round.stats",
                formatBridgeLogContext({
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                  round: turnEndCount,
                  finishReason: event.finishReason,
                  inputTokens: event.usage.inputTokens,
                  outputTokens: event.usage.outputTokens,
                  totalTokens: event.usage.totalTokens,
                  cacheReadTokens: event.usage.inputTokenDetails.cacheReadTokens,
                  cacheWriteTokens: event.usage.inputTokenDetails.cacheWriteTokens,
                  estimatedCostUsd: roundEstimatedCostUsd,
                  estimatedCostUsdTotal: roundEstimatedCostUsdTotal,
                  modelSpec: activeBinding.resolved.spec,
                  costEstimateStatus:
                    roundEstimatedCostUsd !== undefined ? "estimated" : costEstimateStatus,
                  costEstimateReason:
                    roundEstimatedCostUsd === undefined ? costEstimateReason : undefined,
                }),
              );

              void dumpContextAfterTurn(event);
            }

            if (event.type === "turn_abort" && event.reason === "interrupt") {
              transientRetryController.reset();
            }

            if (event.type === "turn_abort") {
              nativeOutput?.stepEnd("canceled");
              if (bufferNoReplyTurnText) {
                finalText = finalText.slice(0, turnTextStartIndex);
              }
              pendingNoReplyTurnText = "";
              pendingNoReplyTurnOutputs = [];
              bufferNoReplyTurnText = true;
              turnFinalAnswerText = "";
              turnHasFinalAnswerPhase = false;
              currentTextPhase = undefined;
              assistantTextPhaseByPartId.clear();
              turnTextStartIndex = finalText.length;
              turnPartialTextStartIndex = state.activeRun?.partialText.length ?? 0;
            }

            if (
              event.type === "turn_retry" ||
              (event.type === "messages_reset" && event.reason === "recovery")
            ) {
              const retainedToolCallIds =
                event.type === "messages_reset"
                  ? toolCallIdsFromMessages(event.messages)
                  : undefined;
              const retainsCurrentTurn = [...currentTurnToolCallIds].some((toolCallId) =>
                retainedToolCallIds?.has(toolCallId),
              );
              const textOnly = retainsCurrentTurn || undefined;
              nativeOutput?.reset(crypto.randomUUID(), nativeStepId(), textOnly);
              if (event.type === "messages_reset" && !retainsCurrentTurn) {
                stableFinalText = attemptStartFinalText;
                stablePartialText = attemptStartPartialText;
              }
              outputPublisher.flush();
              assistantTextPartBoundaryState.lastTextPartId = null;
              assistantTextPartBoundaryState.pendingTextPartStartIds.clear();
              assistantTextPartBoundaryState.pendingRecoveryTextBoundary =
                event.type === "turn_retry" ? event.hadPartialOutput : true;
              finalText = stableFinalText;
              if (state.activeRun?.requestId === next.requestId) {
                state.activeRun.partialText = stablePartialText;
              }
              pendingNoReplyTurnText = "";
              pendingNoReplyTurnOutputs = [];
              bufferNoReplyTurnText = true;
              turnFinalAnswerText = "";
              turnHasFinalAnswerPhase = false;
              currentTextPhase = undefined;
              assistantTextPhaseByPartId.clear();
              turnTextStartIndex = stableFinalText.length;
              turnPartialTextStartIndex = stablePartialText.length;

              publishTextReset(stablePartialText);

              if (retryAttemptHadReasoning) {
                resetReasoningChunks(reasoningChunkState);
                void publishAuxiliaryOutput("failed to clear reasoning after model retry", () =>
                  outputPublisher.publishReasoningBoundary({
                    delta: "",
                    seq: reasoningChunkState.seq,
                  }),
                );
              }
              retryAttemptHadReasoning = false;
            }

            if (event.type === "turn_warnings") {
              streamWarnings.push(...event.warnings);

              logger.warn("model stream warnings", {
                requestId: headers.request_id,
                sessionId: headers.session_id,
                count: event.warnings.length,
                warnings: event.warnings.map((warning) => formatCallWarning(warning)),
              });
            }

            if (
              event.type === "message_update" &&
              event.assistantMessageEvent.type === "text_start"
            ) {
              const phase = openAIMessagePhase(event.assistantMessageEvent.providerMetadata);
              nativeOutput?.textStart({
                partId: event.assistantMessageEvent.id,
                stepId: nativeStepId(),
                phase,
              });
              if (phase !== undefined) {
                assistantTextPhaseByPartId.set(event.assistantMessageEvent.id, phase);
              }
              markAssistantTextPartStarted(
                assistantTextPartBoundaryState,
                event.assistantMessageEvent.id,
              );
            }

            if (
              event.type === "message_update" &&
              event.assistantMessageEvent.type === "text_delta"
            ) {
              const phase =
                openAIMessagePhase(event.assistantMessageEvent.providerMetadata) ??
                assistantTextPhaseByPartId.get(event.assistantMessageEvent.id);
              if (phase === "final_answer" && currentTextPhase === "commentary") {
                if (pendingNoReplyTurnText.length > 0) {
                  if (state.activeRun?.requestId === next.requestId) {
                    state.activeRun.partialText += pendingNoReplyTurnText;
                  }
                  publishPendingNoReplyOutputs();
                  pendingNoReplyTurnText = "";
                }
                bufferNoReplyTurnText = true;
              }
              currentTextPhase = phase ?? currentTextPhase;

              const delta = consumeAssistantTextDelta({
                state: assistantTextPartBoundaryState,
                finalText,
                recoveryPartialText: next.recovery?.partialText,
                partId: event.assistantMessageEvent.id,
                delta: event.assistantMessageEvent.delta,
              });
              const phaseBoundaryPrefixChars = Math.max(
                0,
                delta.length - event.assistantMessageEvent.delta.length,
              );

              finalText += delta;
              if (phase === "final_answer") {
                turnHasFinalAnswerPhase = true;
                turnFinalAnswerText += event.assistantMessageEvent.delta;
              }

              if (bufferNoReplyTurnText) {
                pendingNoReplyTurnText += delta;
                appendPendingNoReplyOutput(
                  event.assistantMessageEvent.id,
                  delta,
                  phase,
                  phaseBoundaryPrefixChars,
                );
                if (!isPossibleNoReplyPrefix(pendingNoReplyTurnText)) {
                  bufferNoReplyTurnText = false;
                  if (state.activeRun?.requestId === next.requestId) {
                    state.activeRun.partialText += pendingNoReplyTurnText;
                  }
                  publishPendingNoReplyOutputs();
                  pendingNoReplyTurnText = "";
                }
              } else {
                if (state.activeRun?.requestId === next.requestId) {
                  state.activeRun.partialText += delta;
                }
                nativeOutput?.textStart({
                  partId: event.assistantMessageEvent.id,
                  stepId: nativeStepId(),
                  phase,
                });
                nativeOutput?.textDelta(
                  event.assistantMessageEvent.id,
                  event.assistantMessageEvent.delta,
                );
                nativeHasText = true;
                outputPublisher.publishText(delta, phase, phaseBoundaryPrefixChars);
              }
            }

            if (
              event.type === "message_update" &&
              event.assistantMessageEvent.type === "text_end"
            ) {
              if (!bufferNoReplyTurnText) nativeOutput?.textEnd(event.assistantMessageEvent.id);
              markAssistantTextPartEnded(
                assistantTextPartBoundaryState,
                event.assistantMessageEvent.id,
              );
              assistantTextPhaseByPartId.delete(event.assistantMessageEvent.id);
            }

            if (
              event.type === "message_update" &&
              event.assistantMessageEvent.type === "thinking_start"
            ) {
              const chunkId = event.assistantMessageEvent.id;
              nativeOutput?.activity({
                activityId: chunkId,
                stepId: nativeStepId(),
                kind: "thinking",
                state: "start",
              });
              retryAttemptHadReasoning = true;
              consumeReasoningChunkEvent(reasoningChunkState, {
                type: "start",
                chunkId,
              });

              void publishAuxiliaryOutput("failed to publish reasoning start", () =>
                outputPublisher.publishReasoningBoundary({ delta: "" }),
              );
            }

            if (
              event.type === "message_update" &&
              event.assistantMessageEvent.type === "thinking_delta"
            ) {
              const chunkId = event.assistantMessageEvent.id;
              const delta = event.assistantMessageEvent.delta;
              retryAttemptHadReasoning = true;
              const update = consumeReasoningChunkEvent(reasoningChunkState, {
                type: "delta",
                chunkId,
                delta,
              });
              if (update.publishStart) {
                void publishAuxiliaryOutput("failed to publish implicit reasoning start", () =>
                  outputPublisher.publishReasoningBoundary({ delta: "" }),
                );
              }

              if (update.snapshot) {
                outputPublisher.publishReasoningSnapshot(update.snapshot, Buffer.byteLength(delta));
              }
            }

            if (
              event.type === "message_update" &&
              event.assistantMessageEvent.type === "thinking_end"
            ) {
              const chunkId = event.assistantMessageEvent.id;
              const reasoning = reasoningChunkState.chunks.get(chunkId)?.trim();
              nativeOutput?.activity({
                activityId: chunkId,
                stepId: nativeStepId(),
                kind: "thinking",
                state: "complete",
                ...(reasoning ? { detail: reasoning } : {}),
              });
              consumeReasoningChunkEvent(reasoningChunkState, {
                type: "end",
                chunkId,
              });
              outputPublisher.flush();
            }

            if (
              (event.type === "tool_execution_start" || event.type === "tool_execution_end") &&
              event.toolName === "skip_reply"
            ) {
              turnHasSkipReplyCall = true;
              if (event.type === "tool_execution_end") finishSkipReplyCall(event);
              return;
            }

            if (event.type === "tool_execution_start") {
              runWait.toolStarted(
                event.toolCallId,
                nativeToolOnlyWaits({ toolName: event.toolName, event }),
              );
              if (nativeOutput)
                publishNativeToolActivity(
                  event.toolCallId,
                  "start",
                  nativeToolActivityLabel({ toolName: event.toolName, event }),
                  undefined,
                  nativeToolActivityDetail({ toolName: event.toolName, event }),
                );
              const startedAt = Date.now();
              toolStartMs.set(event.toolCallId, startedAt);
              currentTurnToolCallIds.add(event.toolCallId);
              state.activeRun?.activeTools.set(event.toolCallId, {
                toolName: event.toolName,
                startedAt,
              });

              void publishAuxiliaryOutput("failed to publish tool start", () =>
                outputPublisher.publishToolCall({
                  toolCallId: event.toolCallId,
                  status: "start",
                  display: `${event.toolName}${formatToolArgsForDisplayWithSpecs(event.toolName, undefined, activeBinding.toolset.specs, undefined, event)}`,
                }),
              );
            }

            if (event.type === "tool_execution_end") {
              telemetryToolCallCount += 1;
              runWait.toolEnded(event.toolCallId);
              state.activeRun?.activeTools.delete(event.toolCallId);
              const started = toolStartMs.get(event.toolCallId);
              const toolDurationMs = started ? Date.now() - started : undefined;
              const toolFailure = summarizeToolFailure({
                toolName: event.toolName,
                isError: event.isError,
                event,
                toolSpecs: activeBinding.toolset.specs,
              });
              const deferredAccepted =
                event.toolName === "subagent_delegate" &&
                decodeDeferredSubagentAcceptedResult(event) !== null;

              let ok: boolean;
              switch (event.toolName) {
                case "subagent_delegate":
                  ok = getSubagentOkFromResult(event) ?? toolFailure.ok;
                  break;
                default:
                  ok = toolFailure.ok;
                  break;
              }
              if (nativeOutput && !deferredAccepted)
                publishNativeToolActivity(
                  event.toolCallId,
                  "end",
                  nativeToolActivityLabel({ toolName: event.toolName, event }),
                  ok,
                  {
                    ...nativeToolActivityDetail({ toolName: event.toolName, event }),
                    ...nativeToolActivityResult({ toolName: event.toolName, event }),
                    ...(toolDurationMs === undefined ? {} : { durationMs: toolDurationMs }),
                  },
                );
              const interruptedForShutdown = shutdownAbortRequestIds.has(headers.request_id);
              const toolFailureError = toolFailure.error ?? "tool failed";

              if (!ok) {
                logger.warn(
                  "tool call failed",
                  formatBridgeLogContext({
                    requestId: headers.request_id,
                    sessionId: headers.session_id,
                    toolCallId: event.toolCallId,
                    toolName: event.toolName,
                    durationMs: toolDurationMs,
                    failureKind: toolFailure.failureKind ?? "soft",
                    failureClass: toolFailure.failureClass,
                    failureCode: toolFailure.failureCode,
                    retryable: toolFailure.retryable,
                    exitCode: toolFailure.exitCode,
                    error: interruptedForShutdown ? "server shutting down" : toolFailureError,
                    argsPreview: formatToolLogPreview({
                      toolName: event.toolName,
                      event,
                      field: "args",
                    }),
                    resultPreview: formatToolLogPreview({
                      toolName: event.toolName,
                      event,
                      field: "result",
                    }),
                  }),
                );
              }

              const toolCompletionLogContext = formatBridgeLogContext({
                requestId: headers.request_id,
                sessionId: headers.session_id,
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                ok,
                deferredAccepted,
                durationMs: toolDurationMs,
                failureKind: ok ? undefined : (toolFailure.failureKind ?? "soft"),
                failureClass: ok ? undefined : toolFailure.failureClass,
                failureCode: ok ? undefined : toolFailure.failureCode,
                retryable: ok ? undefined : toolFailure.retryable,
                exitCode: ok ? undefined : toolFailure.exitCode,
              });
              if (
                shouldLogLevel1ToolCompletionAtInfo(event.toolName, activeBinding.toolset.catalog)
              ) {
                logger.info("tool finished", toolCompletionLogContext);
              } else {
                logger.debug("tool finished", toolCompletionLogContext);
              }

              if (deferredAccepted) {
                return;
              }

              let publishedToolError: string | undefined;
              if (!ok) {
                publishedToolError = interruptedForShutdown
                  ? "server shutting down"
                  : toolFailureError;
              }
              void publishAuxiliaryOutput("failed to publish tool end", () =>
                outputPublisher.publishToolCall({
                  toolCallId: event.toolCallId,
                  status: "end",
                  display: `${event.toolName}${formatToolArgsForDisplayWithSpecs(event.toolName, undefined, activeBinding.toolset.specs, undefined, event)}`,
                  ok,
                  error: publishedToolError,
                }),
              );
            }

            if (event.type === "agent_end" && !finalText) {
              finalText = lastAssistantText(event.messages) ?? finalText;
            }
          });

          if (next.recovery) {
            const recoveredQueuedControls = await materializeForBinding(
              recoveredQueuedControlStoredMessages,
              activeBinding,
            );
            const checkpoint = next.recovery.checkpointMessages;
            skippedReply = await restoreCheckpointSkip(checkpoint);
            settledReplyStart = skippedReply
              ? skippedCheckpointResponseStart(checkpoint, next.requestClient)
              : recoveredReply?.start;
            const interruptedText = interruptedReplyText(
              next.recovery.partialText ?? "",
              agent.state.messages.slice(recoveredResponseStart ?? 0),
            );
            initialMessages =
              settledReplyStart === undefined
                ? [
                    ...(interruptedText
                      ? [{ role: "assistant" as const, content: interruptedText }]
                      : []),
                    ...recoveredQueuedControls,
                  ]
                : recoveredQueuedControls;
            responseStartIndex =
              recoveredResponseStart ??
              settledReplyStart ??
              agent.state.messages.length + initialMessages.length;
          } else if (parsedCustomCommand) {
            initialMessages = [...next.messages];
            agent.appendMessages(initialMessages);
            if (heartbeatContext) agent.appendMessages([heartbeatContext]);
            responseStartIndex = agent.state.messages.length;
            const commandModel = activeBinding.resolved.model;
            const commandProvider =
              typeof commandModel === "string" ? "gateway" : commandModel.provider.split(".")[0]!;
            if (customCommandInput)
              agent.appendMessages(
                buildCustomCommandMessages({
                  ...customCommandInput,
                  provider:
                    activeBinding.resolved.provider === "codex" ? "openai" : commandProvider,
                }),
              );
          } else {
            // Merge messages queued for the same request id before the run started, so they don't
            // become separate runs.
            const coalesced = mergeQueuedForSameRequest(next, state.queue, reservedQueueEntries);
            for (const key of discordInputKeys(coalesced.storedMessages))
              state.activeRun?.heldDiscordInput.add(key);
            const mergedInitial = await materializeForBinding(
              coalesced.storedMessages,
              activeBinding,
            );
            state.activeRun?.setCurrentTurnContext(
              next.currentTurnUserId,
              next.currentTurnMessageRef,
            );
            if (state.activeRun)
              state.activeRun.unreadJoinedDeliveryIds = new Set(
                coalesced.discarded.flatMap(({ requestDeliveryId }) => requestDeliveryId ?? []),
              );
            for (const discarded of coalesced.discarded) {
              if (discarded.requestDeliveryId && state.activeRun) {
                state.activeRun.retainedRequestDeliveries.set(discarded.requestDeliveryId, {
                  kind: "completed",
                  code: "coalesced-into-active-run",
                });
                state.activeRun.checkpointedRetainedRequestDeliveryIds.add(
                  discarded.requestDeliveryId,
                );
                for (const retained of discarded.retainedRequestDeliveries ?? []) {
                  state.activeRun.retainedRequestDeliveries.set(
                    retained.requestDeliveryId,
                    retained.outcome,
                  );
                  state.activeRun.checkpointedRetainedRequestDeliveryIds.add(
                    retained.requestDeliveryId,
                  );
                }
              }
              if (discarded.identityOwner)
                requestMessageCache.releaseOwner(discarded.identityOwner);
            }
            if (state.activeRun) state.activeRun.corePrimaryLineage = next.corePrimaryLineage;
            const control = parseRequestControlFromRaw(next.raw);
            const reportAutoInjectedThreadSearchError = (
              message: string,
              error: BusAgentRunnerErrorProjection,
            ): void => {
              logger.warn(message, {
                requestId: headers.request_id,
                sessionId: headers.session_id,
                ...error.details,
                error: error.message,
              });
            };
            const autoInjectedThreadSearchMessages =
              runProfile === "primary" &&
              !isHeartbeatSessionId(headers.session_id) &&
              !control.cancel &&
              !control.requiresActive
                ? await waitForPreAgent(
                    maybeBuildAutoInjectedThreadSearchMessages({
                      surface: next.requestClient === "native" ? "native" : "discord",
                      cfg,
                      conversationThreads:
                        next.requestClient === "native"
                          ? params.nativeConversationThreads?.({
                              requestId: next.requestId,
                              requestDeliveryId: next.requestDeliveryId ?? "",
                              sessionId: next.sessionId,
                              raw: next.raw,
                            })
                          : params.conversationThreads,
                      requestId: headers.request_id,
                      sessionId: headers.session_id,
                      contextAvailable: activeBinding.toolset.specs.has("context"),
                      ownSessionOnly: runSafetyMode !== "trusted",
                      raw: next.raw,
                      previousMessages: agent.state.messages,
                      userMessages: mergedInitial,
                      loadDecisionUserMessages: coalesced.storedMessages.some(
                        (message) =>
                          message.role === "user" &&
                          Array.isArray(message.content) &&
                          message.content.some(
                            (part) => part.type === "resource" || part.type === "blob",
                          ),
                      )
                        ? () =>
                            materializeForBinding(
                              coalesced.storedMessages,
                              activeBinding,
                              undefined,
                              { family: "ai-sdk", supportsImage: true, supportsPdf: false },
                            )
                        : undefined,
                      publishToolStatus: publishNonAgentToolStatus,
                      onError: reportAutoInjectedThreadSearchError,
                      onDecisionEvaluated: (event) => {
                        logger.info("conversation.thread.auto_inject.gate", {
                          requestId: headers.request_id,
                          sessionId: headers.session_id,
                          ...event,
                        });
                      },
                      onInjected: (event) => {
                        logger.info("conversation.thread.auto_inject.appended", {
                          requestId: headers.request_id,
                          sessionId: headers.session_id,
                          toolCallId: event.toolCallId,
                          mode: event.mode,
                          limit: event.limit,
                          minScore: event.minScore,
                          searchCount: event.searches.length,
                          queryCount: event.searches.reduce(
                            (sum, queries) => sum + queries.length,
                            0,
                          ),
                          searches: event.searches,
                          participantFilterUserCount: event.participantFilterUserCount,
                          appendedCount: event.entries.length,
                          entries: event.entries,
                          ranking: event.ranking,
                          highestRejectedByConfidence: event.highestRejectedByConfidence,
                          expansionMinConfidence: event.expansionMinConfidence,
                          corpusDocumentCount: event.corpusDocumentCount,
                        });
                      },
                    }),
                  )
                : [];
            initialMessages = [...mergedInitial, ...autoInjectedThreadSearchMessages];
            if (
              autoInjectedThreadSearchMessages.length > 0 &&
              runProfile === "primary" &&
              next.requestClient === "discord"
            ) {
              next.corePrimaryLineage = appendGeneratedContextLineage({
                lineage: next.corePrimaryLineage,
                canonicalMessages: coalesced.storedMessages,
                injectedMessages: autoInjectedThreadSearchMessages,
              });
              if (state.activeRun) state.activeRun.corePrimaryLineage = next.corePrimaryLineage;
            }
            initialMessagesEndWithGeneratedContext = autoInjectedThreadSearchMessages.length > 0;
            responseStartIndex = agent.state.messages.length + initialMessages.length;
          }

          if (cancelledByRequestId.has(headers.request_id)) {
            requestTerminalKind = "cancelled";
            const finalText = "Cancelled.";
            if (next.recovery) await saveUnfinishedRun(finalText);
            await publishCurrentLifecycle({
              state: "cancelled",
              detail: "cancelled by interrupt",
              output: finalText,
            });
            await publishTerminalResponseText({ finalText, adds: true });
            return;
          }

          const heartbeatAgent = agent;
          const recordContextLineage = (
            messages: ModelMessage[],
            source: "heartbeat-context" | "restart-context",
          ) => {
            if (runProfile !== "primary" || next.requestClient !== "discord") return;
            next.corePrimaryLineage = appendGeneratedContextLineage({
              lineage: next.corePrimaryLineage,
              canonicalMessages: projectLineageMessages([
                ...heartbeatAgent.state.messages,
                ...initialMessages,
              ]),
              injectedMessages: messages,
              source,
            });
            if (state.activeRun) state.activeRun.corePrimaryLineage = next.corePrimaryLineage;
          };
          const refreshHeartbeatContext = () => {
            if (!heartbeatContext || !isHeartbeatSessionId(headers.session_id)) return;
            const refreshed = heartbeatAgent.state.messages.map((message) =>
              generatedMessageMetadata(message)?.id === `${headers.request_id}:heartbeat-context`
                ? heartbeatContext
                : message,
            );
            const replaced = heartbeatAgent.replaceMessages(refreshed, {
              preserveRecoveryCheckpoint: true,
            });
            if (replaced.isErr()) return signalBusAgentRunnerHostFailure(replaced.error);
          };
          const appendHeartbeatContextForRun = (asksModel: boolean) => {
            if (!heartbeatContext || parsedCustomCommand) return;
            const alreadyPresent = heartbeatAgent.state.messages.some(
              (message) =>
                generatedMessageMetadata(message)?.id === `${headers.request_id}:heartbeat-context`,
            );
            if (alreadyPresent) return refreshHeartbeatContext();
            if (!asksModel) return;
            if (recoveredInputEnd === undefined)
              recordContextLineage([heartbeatContext], "heartbeat-context");
            initialMessages = [...initialMessages, heartbeatContext];
            initialMessagesEndWithGeneratedContext = true;
            if (recoveredResponseStart === undefined && settledReplyStart === undefined)
              responseStartIndex += 1;
          };

          // An answer in the history does not show that a model has read what comes before it, because Core itself
          // answers for a cancelled run. Only a finished reply of this request does.
          lastBoundaryModelInputMessages =
            settledReplyStart === undefined ? [] : [...agent.state.messages];
          // Events waiting since the last run reach the model with this run's first turn.
          const startingChildren =
            (next.resumed || next.recovery) && liveParentSession
              ? (
                  await drainDeferredCompletions({
                    modelInputMessages: lastBoundaryModelInputMessages,
                  })
                ).unwrapOr({ append: [], forceNextTurn: false }).append
              : [];
          const startingJobEvents = (
            await drainJobEvents(lastBoundaryModelInputMessages, [
              ...agent.state.messages,
              ...initialMessages,
            ])
          ).append;
          const held = new Set(state.activeRun?.heldDiscordInput);
          const prepareStartupInput = async (entry: Enqueued) => {
            const missing = withoutDiscordInput(entry.storedMessages, held);
            for (const key of discordInputKeys(missing)) held.add(key);
            return {
              entry,
              missing,
              messages: await materializeForBinding(missing, activeBinding),
            };
          };
          const startupInputs: Awaited<ReturnType<typeof prepareStartupInput>>[] = [];
          const prepared = new Set<Enqueued>();
          while (!parsedCustomCommand) {
            const pending = pendingStartupInputs(next, state.queue, reservedQueueEntries).filter(
              (entry) => !prepared.has(entry),
            );
            if (!pending.length) break;
            for (const entry of pending) prepared.add(entry);
            startupInputs.push(...(await Promise.all(pending.map(prepareStartupInput))));
          }
          if (scheduled || startupInputs.length) requireCurrentInput();
          for (const { entry, missing, messages } of startupInputs) {
            const run = state.activeRun;
            const id = entry.requestDeliveryId;
            if (!run || !state.queue.includes(entry) || reservedQueueEntries.has(entry)) continue;
            const expired = skipsWake(entry);
            removeQueuedEntriesByReference(state.queue, [entry]);
            releaseControlOwners([entry]);
            if (id) run.checkpointedRetainedRequestDeliveryIds.add(id);
            if (expired) {
              if (id) run.retainedRequestDeliveries.set(id, expiredWakeOutcome(entry));
              continue;
            }
            if (id)
              run.retainedRequestDeliveries.set(id, {
                kind: "completed",
                code: next.recovery
                  ? "active-control-projection-recovered"
                  : "coalesced-into-active-run",
              });
            for (const nested of entry.retainedRequestDeliveries ?? []) {
              run.retainedRequestDeliveries.set(nested.requestDeliveryId, nested.outcome);
              run.checkpointedRetainedRequestDeliveryIds.add(nested.requestDeliveryId);
            }
            if (holdsAllInput(entry.storedMessages, missing)) continue;
            for (const key of discordInputKeys(missing)) run.heldDiscordInput.add(key);
            run.unreadControls = [...run.unreadControls, { ...entry, identityOwner: undefined }];
            run.setCurrentTurnContext(entry.currentTurnUserId, entry.currentTurnMessageRef);
            next.promptMessageIds = joinPromptMessageIds(
              next.promptMessageIds,
              entry.promptMessageIds,
            );
            if (!next.recovery && next.requestClient === "discord") {
              next.corePrimaryLineage = joinCorePrimaryLineages(next.corePrimaryLineage, [
                entry.corePrimaryLineage,
              ]);
              run.corePrimaryLineage = next.corePrimaryLineage;
            }
            initialMessages.push(...messages);
            if (recoveredResponseStart === undefined && settledReplyStart === undefined)
              responseStartIndex += messages.length;
          }
          const startingQuestions = restoredQuestions.length ? deferredQuestions() : [];
          const startingAnswers = startingQuestions.length
            ? questionContinuation.drain(startingQuestions, [
                ...agent.state.messages,
                ...initialMessages,
              ])
            : [];
          const parkForQuestion =
            restoringQuestionWait &&
            startingQuestions.some((call) => call.state === "pending") &&
            !startingAnswers.length &&
            (pastProgressDeadline() ||
              (!startingChildren.length &&
                !startingJobEvents.length &&
                !state.activeRun?.unreadControls.length &&
                !state.activeRun?.unreadJoinedDeliveryIds.size &&
                !state.activeRun?.queuedControlEntries.size));
          restoringQuestionWait = parkForQuestion;
          const asksModel =
            settledReplyStart === undefined ||
            initialMessages.length > 0 ||
            startingChildren.length > 0 ||
            startingAnswers.length > 0 ||
            startingJobEvents.length > 0;
          appendHeartbeatContextForRun(asksModel);
          const notices = asksModel
            ? disruptions.initialNotices([...agent.state.messages, ...initialMessages])
            : [];
          if (
            notices.length &&
            !parsedCustomCommand &&
            !next.recovery &&
            next.corePrimaryLineage?.state === "complete"
          ) {
            recordContextLineage(notices, "restart-context");
          }
          if (recoveredResponseStart === undefined && settledReplyStart === undefined)
            responseStartIndex += notices.length;
          const startingEvents = [
            ...notices,
            ...(parkForQuestion ? [] : startingChildren),
            ...(parkForQuestion ? [] : startingJobEvents),
            ...startingAnswers,
          ];
          if (startingEvents.length > 0) {
            if (parsedCustomCommand) {
              agent.appendMessages(startingEvents);
              responseStartIndex = agent.state.messages.length;
            } else {
              initialMessages = [...initialMessages, ...startingEvents];
              initialMessagesEndWithGeneratedContext = true;
            }
          }

          // The drain abort pass may have run while setup awaited, before the agent could stop.
          if (shutdownAbortRequestIds.delete(headers.request_id)) {
            return signalBusAgentRunnerHostFailure(new ShutdownDrainingAbort());
          }
          if (state.activeRun) state.activeRun.started = true;
          runIdleWatchdog?.start();

          if (parkForQuestion) {
            agent.appendMessages(initialMessages);
          } else if (parsedCustomCommand) {
            await waitForRunAtHost(agent.continue());
          } else if (initialMessagesEndWithGeneratedContext) {
            agent.appendMessages(initialMessages);
            await waitForRunAtHost(agent.continue());
          } else if (initialMessages.length > 0 || settledReplyStart === undefined) {
            await waitForRunAtHost(agent.prompt(initialMessages));
          }

          while (true) {
            if (restoringQuestionWait) restoringQuestionWait = false;
            else await waitForRunAtHost(agent.waitForIdle(), "idle");

            if (shutdownAbortRequestIds.delete(headers.request_id)) {
              return signalBusAgentRunnerHostFailure(new ShutdownDrainingAbort());
            }

            if (cancelledByRequestId.has(headers.request_id)) break;
            const continuationWaitVersion = continuationSignalVersion;
            const deferredWaitState = liveParentSession?.snapshot();

            // The agent has gone idle, so it has seen every event already in its history.
            const events = deferredWaitState?.hasPendingCompletions
              ? (
                  await drainDeferredCompletions({
                    modelInputMessages: lastBoundaryModelInputMessages,
                  })
                ).unwrapOr({ append: [], forceNextTurn: false })
              : await drainJobEvents(agent.state.messages);
            if (cancelledByRequestId.has(headers.request_id)) break;
            // An input that joined during the read has already started the next turn.
            if (agent.state.isStreaming) continue;
            const questions = deferredQuestions();
            const answers = questionContinuation.drain(questions, agent.state.messages);
            const pendingQuestions = questions.filter((question) => question.state === "pending");
            const keepWaiting =
              pendingQuestions.length > 0 && !answers.length && pastProgressDeadline();
            if (!keepWaiting && (answers.length || events.append.length || events.forceNextTurn)) {
              requireCurrentInput();
              agent.appendMessages([...events.append, ...answers]);
              await waitForRunAtHost(agent.continue());
              continue;
            }
            if (!keepWaiting && deferredWaitState?.hasPendingCompletions) {
              if (liveParentSession?.snapshot().hasPendingCompletions) {
                runSpeed.enterIdleWait();
                await waitForRunAtHost(
                  waitForDeferredWake(deferredWaitState.signalVersion, continuationWaitVersion),
                  "idle",
                );
              }
              continue;
            }
            if (pendingQuestions.length > 0) {
              runWait.enterIdleWait();
              runSpeed.enterIdleWait();
              runIdleWatchdog?.pause();
              await waitForQuestion(
                new Set(pendingQuestions.map((question) => question.questionCallId)),
                continuationWaitVersion,
                deferredWaitState?.hasOutstandingRuns ? deferredWaitState.signalVersion : undefined,
                deferJobLookup,
              );
              runIdleWatchdog?.start();
              if (cancelledByRequestId.has(headers.request_id)) break;
              continue;
            }
            const awaitingJob = params.jobs?.hasActiveAwait(next.requestId);
            if (awaitingJob === null) {
              awaitJobRetries ??= storageRetries.fork();
              if (!(await awaitJobRetries.wait(0)))
                return deferJobLookup(new Error("Could not confirm whether an awaited job ended"));
              // The command can finish during the wait. Drain its event before checking again.
              continue;
            }
            awaitJobRetries = undefined;
            if (awaitingJob) {
              runWait.enterIdleWait();
              runSpeed.enterIdleWait();
              runIdleWatchdog?.pause();
              await waitForDeferredWake(
                deferredWaitState?.signalVersion ?? 0,
                continuationWaitVersion,
              );
              runIdleWatchdog?.start();
              if (cancelledByRequestId.has(headers.request_id)) break;
              continue;
            }
            // A job that ended after the drain above left an event this request has not seen.
            if (continuationSignalVersion !== continuationWaitVersion && hasPendingJobEvents()) {
              continue;
            }
            if (!deferredWaitState?.hasOutstandingRuns || !liveParentSession) {
              // A control applied while the checks above awaited may have started another turn.
              if (agent.state.isStreaming) continue;
              break;
            }

            runWait.enterIdleWait();
            runSpeed.enterIdleWait();
            await waitForRunAtHost(
              waitForDeferredWake(deferredWaitState.signalVersion, continuationWaitVersion),
              "idle",
            );
            if (agent.state.isStreaming) {
              continue;
            }
          }
          // Finalization reads the agent's messages as they are now, so a control that lands from
          // here on misses this run instead of starting a model call whose answer nobody reads.
          if (state.activeRun) state.activeRun.acceptsInput = false;
          runWait.resume();
          runSpeed.resume();
          runIdleWatchdog?.stop();

          let isCancelled = cancelledByRequestId.has(headers.request_id);
          if (isCancelled) {
            coreNamedClaudeRuntime?.markTerminalFailure(true);
            corePrimaryClaudeRuntime?.markTerminalFailure(true);
          }
          if (isCancelled && !finalText) {
            finalText = "Cancelled.";
          }

          const terminalDeliveryText = isCancelled
            ? finalText
            : (lastCompletedTurnFinalAnswerText ?? finalText);
          const isHeartbeatAckOnly =
            isHeartbeatSessionId(headers.session_id) && isHeartbeatAckText(terminalDeliveryText);
          const delivery =
            finalText.length === 0 && ((!isCancelled && skippedReply) || lastCompletedTurnWasSilent)
              ? "skip"
              : resolveReplyDeliveryFromFinalText(terminalDeliveryText);
          if (
            !isCancelled &&
            delivery !== "skip" &&
            !isHeartbeatAckOnly &&
            finalText.length === 0
          ) {
            return signalBusAgentRunnerHostFailure(
              new Error(
                buildNoAssistantTextError({
                  provider: activeBinding.resolved.provider,
                  modelId: activeBinding.resolved.modelId,
                  finishReason: runStats.lastTurnFinishReason,
                  warningSummary: summarizeCallWarnings(streamWarnings) ?? undefined,
                }),
              ),
            );
          }

          const shouldSkipSurfaceReply = delivery === "skip" || isHeartbeatAckOnly;
          // skip_reply already logged its decision with the reason.
          if (shouldSkipSurfaceReply && !skippedReply) {
            logger.info("agent requested skip reply", {
              requestId: headers.request_id,
              sessionId: headers.session_id,
            });
            finalText = "";
          }

          const responseMessages = runStats.finalMessages
            ? runStats.finalMessages.slice(responseStartIndex)
            : [];
          await saveHeartbeatHandoffs(responseMessages);

          const transcriptStore = params.transcriptStore;
          const skippedDiscordWake = Boolean(
            skippedReply && next.requestClient === "discord" && isJobWakeRequestRaw(next.raw),
          );
          // Composition replays this row after the skipped Discord input. A compacted run's response
          // slice is not aligned with its input, so it keeps only the skip decision row.
          const shouldSaveDiscordSkipTranscript = Boolean(
            skippedReply &&
            runProfile === "primary" &&
            next.requestClient === "discord" &&
            completedCompactionCount === 0,
          );
          if (
            transcriptStore &&
            (skippedDiscordWake ||
              shouldSaveDiscordSkipTranscript ||
              !shouldSkipSurfaceReply ||
              ownsSessionHistory ||
              next.requestClient === "native")
          ) {
            const persistedTranscript = await captureBusAgentRunnerOperation(
              "successful transcript persistence",
              async () => {
                const finalMessagesForPersistence = runStats.finalMessages ?? agent.state.messages;
                // Retention deletes old checkpoints, which a surface can replace.
                const checkpointMeta = resolveCompactionCheckpointMeta({
                  isPrimary: !ownsSessionHistory,
                  isCancelled,
                  shouldSkipSurfaceReply,
                  completedCompactionCount,
                });
                const isCompactionCheckpoint = checkpointMeta !== undefined;
                const persistenceCandidates = (() => {
                  // The next wake finds the history before this one in the earlier rows. A summary is in none of
                  // them, so without it each wake would compact the same history again.
                  if (skippedDiscordWake && completedCompactionCount > 0)
                    return [...finalMessagesForPersistence];
                  if (skippedDiscordWake) {
                    const lineage = state.activeRun?.corePrimaryLineage ?? next.corePrimaryLineage;
                    return finalMessagesForPersistence.slice(lineage?.currentCanonicalStart ?? 0);
                  }
                  if (isCancelled) return selectUnfinishedRunMessages();
                  return selectPersistedTranscriptMessages({
                    finalMessages: finalMessagesForPersistence,
                    responseStartIndex,
                    isPrimary: !ownsSessionHistory,
                    didCompact: isCompactionCheckpoint,
                    didRepairHistory: recoveredAnthropicThinking,
                    ...(next.requestClient === "native"
                      ? {
                          native: {
                            requestId: headers.request_id,
                            requestMessages: next.messages,
                          },
                        }
                      : {}),
                  });
                })();
                const persistedMessages = await projectTranscriptMessagesForPersistence({
                  identityProjection: storedMessageIdentity,
                  providerMessages: persistenceCandidates,
                  blobStore: params.blobStore,
                  transcriptStore,
                });
                const terminalPrimaryLineage = resolveTerminalCorePrimaryLineage({
                  lineage: state.activeRun?.corePrimaryLineage ?? next.corePrimaryLineage,
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                  transcriptStore,
                });
                const targetProviderFamily = classifyHistoryProviderFamily({
                  type: activeBinding.resolved.provider,
                });
                let providerState: HistoryProviderState | undefined;
                if (runProfile === "primary") {
                  providerState = resolveCorePrimaryTranscriptProviderState({
                    targetFamily: targetProviderFamily,
                    lineage: terminalPrimaryLineage,
                    transcriptStore,
                  });
                } else if (stableNamedContinuation && !isCancelled) {
                  const sourceProviderState =
                    seededSessionTranscript === null
                      ? "empty-history"
                      : (seededSessionTranscript.providerState ?? "unknown-populated-history");
                  providerState = advanceHistoryProviderState(
                    sourceProviderState,
                    targetProviderFamily,
                  );
                }
                const canPublishCorePrimaryClaude =
                  corePrimaryClaudeRuntime !== null &&
                  !shouldSkipSurfaceReply &&
                  terminalPrimaryLineage?.state === "complete" &&
                  !isCompactionCheckpoint;

                const savedTranscript = await saveTranscript(transcriptStore, {
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                  requestClient: headers.request_client,
                  messages: persistedMessages,
                  finalText,
                  modelLabel: resolvedModelLabel,
                  contextMeta: checkpointMeta,
                  loadedCatalogIds: toolAuthority.snapshot(),
                  promptComposedTs: next.promptComposedTs,
                  replacesSessionHistory: isHeartbeatRun,
                  ...(providerState && !coreNamedClaudeRuntime && !canPublishCorePrimaryClaude
                    ? { providerState }
                    : {}),
                  ...(runProfile === "primary"
                    ? persistedCompleteLineage(terminalPrimaryLineage)
                    : {}),
                  ...(stableNamedContinuation && !isCancelled && !coreNamedClaudeRuntime
                    ? {
                        stableNamedRequestClient: stableNamedContinuation.requestClient,
                      }
                    : {}),
                });
                if (savedTranscript.isErr()) {
                  coreNamedClaudeRuntime?.markTerminalFailure(false);
                  corePrimaryClaudeRuntime?.markTerminalFailure(false);
                  if (!isCancelled && TranscriptStoreSqliteDriverFailure.is(savedTranscript.error))
                    resultUnstored = true;
                  logger.error(
                    "failed to persist transcript",
                    formatBridgeLogContext({
                      requestId: headers.request_id,
                      sessionId: headers.session_id,
                      errorTag: savedTranscript.error.name,
                      errorMessage: savedTranscript.error.message,
                    }),
                  );
                  return signalBusAgentRunnerHostFailure(savedTranscript.error);
                }
                if (coreNamedClaudeRuntime && !isCancelled) {
                  if (!providerState) {
                    return signalBusAgentRunnerHostFailure(
                      new Error("Core named Claude finalization requires provider history state"),
                    );
                  }
                  const verified = transcriptStore.getRequestTranscript?.({
                    requestId: headers.request_id,
                  });
                  const verifiedTranscript =
                    verified?.match({
                      ok: (value) => value,
                      err: () => null,
                    }) ?? null;
                  const expectedHash = requireStoredMessageHash(persistedMessages);
                  if (
                    !verifiedTranscript ||
                    verifiedTranscript.messages.length !== persistedMessages.length ||
                    requireStoredMessageHash(verifiedTranscript.messages) !== expectedHash
                  ) {
                    return signalBusAgentRunnerHostFailure(
                      new Error("persisted Core named transcript failed canonical re-read"),
                    );
                  }
                  const canonicalMessages = await materializeStoredMessagesV1({
                    messages: persistedMessages,
                    blobStore: params.blobStore,
                    identityProjection: storedMessageIdentity,
                  }).then(unwrapOrSignalHostFailure);
                  const promoted = await coreNamedClaudeRuntime.finalize({
                    terminalTranscript: verifiedTranscript,
                    canonicalMessages,
                    storedCanonicalMessages: persistedMessages,
                    providerState,
                    isCancellationRequested: () => cancelledByRequestId.has(headers.request_id),
                  });
                  const cancelledDuringFinalization = cancelledByRequestId.has(headers.request_id);
                  isCancelled ||= cancelledDuringFinalization;
                  logger.info(
                    "Core named Claude binding promotion",
                    formatBridgeLogContext({
                      requestId: headers.request_id,
                      sessionId: headers.session_id,
                      promoted,
                    }),
                  );
                }
                if (corePrimaryClaudeRuntime && !isCancelled && canPublishCorePrimaryClaude) {
                  if (!providerState) {
                    return signalBusAgentRunnerHostFailure(
                      new Error("Core primary Claude finalization requires provider history state"),
                    );
                  }
                  const verified = transcriptStore.getRequestTranscript?.({
                    requestId: headers.request_id,
                  });
                  const verifiedManifest = transcriptStore.getCorePrimaryLineageManifest?.({
                    requestId: headers.request_id,
                  });
                  const verifiedTranscript =
                    verified?.match({
                      ok: (value) => value,
                      err: () => null,
                    }) ?? null;
                  const manifest =
                    verifiedManifest?.match({
                      ok: (value) => value,
                      err: () => null,
                    }) ?? null;
                  const expectedHash = requireStoredMessageHash(persistedMessages);
                  const terminalCanonicalMessages = runStats.finalMessages ?? agent.state.messages;
                  if (
                    !verifiedTranscript ||
                    !manifest ||
                    verifiedTranscript.providerState != null ||
                    verifiedTranscript.messages.length !== persistedMessages.length ||
                    requireStoredMessageHash(verifiedTranscript.messages) !== expectedHash
                  ) {
                    return signalBusAgentRunnerHostFailure(
                      new Error("persisted Core primary transcript failed canonical re-read"),
                    );
                  }
                  const promoted = await corePrimaryClaudeRuntime.finalize({
                    terminalTranscript: verifiedTranscript,
                    canonicalMessages: terminalCanonicalMessages,
                    providerState,
                    isCancellationRequested: () => cancelledByRequestId.has(headers.request_id),
                  });
                  const cancelledDuringFinalization = cancelledByRequestId.has(headers.request_id);
                  isCancelled ||= cancelledDuringFinalization;
                  logger.info(
                    "Core primary Claude binding promotion",
                    formatBridgeLogContext({
                      requestId: headers.request_id,
                      sessionId: headers.session_id,
                      promoted,
                    }),
                  );
                } else if (corePrimaryClaudeRuntime && !isCancelled) {
                  corePrimaryClaudeRuntime.markTerminalFailure(false);
                }
                if (isCompactionCheckpoint) {
                  transcriptHasCompactionCheckpoint = true;
                  logger.info(
                    "compaction checkpoint persisted",
                    formatBridgeLogContext({
                      requestId: headers.request_id,
                      sessionId: headers.session_id,
                      messageCount: persistedMessages.length,
                      compactionCount: completedCompactionCount,
                      formatVersion: COMPACTION_CHECKPOINT_FORMAT_VERSION,
                    }),
                  );
                }
              },
            );
            if (persistedTranscript.isErr()) {
              coreNamedClaudeRuntime?.markTerminalFailure(false);
              corePrimaryClaudeRuntime?.markTerminalFailure(false);
              logger.error(
                "failed to persist transcript",
                formatBridgeTaggedErrorForLog(persistedTranscript.error, {
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                }),
              );
              return signalBusAgentRunnerHostFailure(persistedTranscript.error);
            }
          }
          if (corePrimaryClaudeRuntime && shouldSkipSurfaceReply) {
            corePrimaryClaudeRuntime.markTerminalFailure(false);
          }

          const speed = runSpeed.measure(runStats.totalUsage?.outputTokens);
          const ttftMs = speed.ttftMs;
          const tps = runStats.lastTurnFinishReason === "stop" ? speed.tokensPerSecond : null;

          const icLine = buildInputCompositionLine({
            system: systemPromptToText(agent.state.system),
            initialMessages,
            responseMessages,
            tools: agent.state.tools,
          });

          const modelLabel = activeBinding.resolved.modelId;
          const statsForNerds = getStatsForNerdsOptions(cfg.agent.statsForNerds);
          const statsForNerdsLine = statsForNerds.enabled
            ? buildStatsLine({
                modelLabel,
                usage: runStats.totalUsage,
                ttftMs,
                tps,
                icLine: statsForNerds.verbose ? icLine : null,
              })
            : undefined;

          const estimatedCostUsdFromTotalUsage = didSwitchModel
            ? undefined
            : estimateUsageCostUsd(runStats.totalUsage);
          const estimatedCostUsdTotal =
            estimatedCostUsdFromTotalUsage ?? roundEstimatedCostUsdTotal;
          const resolvedCostEstimateStatus =
            estimatedCostUsdTotal !== undefined ? "estimated" : costEstimateStatus;
          const resolvedCostEstimateReason =
            estimatedCostUsdTotal !== undefined ? undefined : costEstimateReason;

          await publishCurrentLifecycle({
            state: isCancelled ? "cancelled" : "resolved",
            detail: isCancelled ? "cancelled by interrupt" : undefined,
            output: finalText,
            usage: runStats.totalUsage
              ? {
                  inputTokens: runStats.totalUsage.inputTokens ?? 0,
                  outputTokens: runStats.totalUsage.outputTokens ?? 0,
                  totalTokens: runStats.totalUsage.totalTokens ?? 0,
                }
              : undefined,
          });

          hasFinishedAnswer = true;
          await publishTerminalResponseText(
            {
              finalText,
              delivery,
              statsForNerdsLine,
              usage: runStats.totalUsage
                ? {
                    inputTokens: runStats.totalUsage.inputTokens ?? 0,
                    outputTokens: runStats.totalUsage.outputTokens ?? 0,
                    totalTokens: runStats.totalUsage.totalTokens ?? 0,
                  }
                : undefined,
            },
            isCancelled ? "cancelled" : "completed",
          );
          emitTelemetryAgentRun({
            status: isCancelled ? "cancelled" : "resolved",
            durationMs: Date.now() - runStartedAt,
            provider: activeBinding.resolved.provider,
            modelId: activeBinding.resolved.modelId,
            modelSpec: activeBinding.resolved.spec,
            ttftMs,
            transcriptMessageCount: (runStats.finalMessages ?? agent.state.messages).length,
            estimatedCostUsd: estimatedCostUsdTotal,
          });
          logger.info(
            "agent run resolved",
            formatBridgeLogContext({
              requestId: headers.request_id,
              model: activeBinding.resolved.spec,
              durationMs: Date.now() - runStartedAt,
              turns: turnEndCount,
              transcriptMessageCount: (runStats.finalMessages ?? agent.state.messages).length,
              transcriptHasCompactionCheckpoint,
              finalTextChars: finalText.length,
              ttftMs,
              tokensPerSecond: tps,
              inputComposition: icLine,
              inputTokens: runStats.totalUsage?.inputTokens,
              outputTokens: runStats.totalUsage?.outputTokens,
              totalTokens: runStats.totalUsage?.totalTokens,
              noCacheTokens: runStats.totalUsage?.inputTokenDetails.noCacheTokens,
              cacheReadTokens: runStats.totalUsage?.inputTokenDetails.cacheReadTokens,
              cacheWriteTokens: runStats.totalUsage?.inputTokenDetails.cacheWriteTokens,
              textTokens: runStats.totalUsage?.outputTokenDetails.textTokens,
              reasoningTokens: runStats.totalUsage?.outputTokenDetails.reasoningTokens,
              estimatedCostUsd: estimatedCostUsdTotal,
              costEstimateStatus: resolvedCostEstimateStatus,
              costEstimateReason: resolvedCostEstimateReason,
              estimatedCostTurnCoverage:
                turnEndCount > 0 ? roundEstimatedCostCount / turnEndCount : undefined,
            }),
          );
        },
        (panic) => {
          terminalPanic = panic;
        },
      );
      // A run that failed or returned early must also send later input to the next run.
      if (state.activeRun) state.activeRun.acceptsInput = false;
      if (runResult.isErr()) {
        const failure = runResult.error;
        // The bus repeats what Redis does not take until Core stops.
        const isUntoldByStop =
          failure.failureKind === "event-bus-unavailable" && !hasFinishedAnswer;
        // A stop also ends the wait for a storage that does not answer.
        const isUnreadByStop = draining && failure.failureKind === "storage-unavailable";
        const isBrokenOffByStop =
          failure.failureKind === "shutdown-draining" ||
          isUntoldByStop ||
          isUnreadByStop ||
          (shutdownAbortRequestIds.has(headers.request_id) &&
            failure.failureKind !== "pre-agent-cancelled");
        const failedCoreNamedRuntime = getCoreNamedClaudeRuntime();
        const failedCorePrimaryRuntime = getCorePrimaryClaudeRuntime();
        runIdleWatchdog?.stop();

        if (isBrokenOffByStop) {
          shouldTerminalizeRequest = false;
          failedCoreNamedRuntime?.markUncertain();
          failedCorePrimaryRuntime?.markUncertain();
        } else if (failure.failureKind === "pre-agent-cancelled") {
          failedCoreNamedRuntime?.markTerminalFailure(true);
          failedCorePrimaryRuntime?.markTerminalFailure(true);
        } else {
          failedCoreNamedRuntime?.markTerminalFailure(false);
          failedCorePrimaryRuntime?.markTerminalFailure(false);
        }

        if (activeCustomCommandTool) {
          const { toolCallId, display } = activeCustomCommandTool;
          activeCustomCommandTool = null;
          let customCommandError: string;
          if (failure.failureKind === "pre-agent-cancelled") {
            customCommandError = "cancelled by interrupt";
          } else {
            customCommandError = failure.displayMessage;
          }
          await captureBusAgentRunnerOperation("custom command failure status publish", () =>
            publishNonAgentToolStatus({
              toolCallId,
              status: "end",
              display,
              ok: false,
              error: customCommandError,
            }),
          );
        }

        const timedOutOperation = getActiveRunOperation();
        if (
          (failure.failureKind === "idle-timeout" ||
            failure.failureKind === "pre-agent-cancelled") &&
          timedOutOperation
        ) {
          const observeTimedOutOperation = captureBusAgentRunnerOperation(
            "cancelled agent operation settlement",
            () => timedOutOperation,
            (panic) => {
              terminalPanic ??= panic;
            },
          ).then(() => true);
          const settled = await Promise.race([
            observeTimedOutOperation,
            Bun.sleep(AGENT_TIMEOUT_ABORT_GRACE_MS).then(() => false),
          ]);
          if (!settled) {
            logger.warn(
              "agent operation did not settle after cancellation grace period",
              formatBridgeLogContext({
                requestId: headers.request_id,
                sessionId: headers.session_id,
                reason: failure.failureKind === "idle-timeout" ? "idle_timeout" : "cancelled",
                abortGraceMs: AGENT_TIMEOUT_ABORT_GRACE_MS,
              }),
            );
          }
        }

        if (isBrokenOffByStop) {
          preserveWorkflowClaim = true;
          if (workflowHint) {
            params.durableWorkflowStore?.releaseWorkflowRequestClaim(
              next.requestId,
              workflowRunnerOwnerId,
              Date.now(),
            );
          }
          logger.info("agent run interrupted after shutdown drain deadline", {
            requestId: headers.request_id,
            sessionId: headers.session_id,
            durationMs: Date.now() - runStartedAt,
          });
          return { status: "return", value: undefined } as const;
        }

        if (resultUnstored || mergedWakeExpired) return leaveAccepted(failure);

        if (wakeExpired) {
          requestTerminalKind = "cancelled";
          await publishCurrentLifecycle({ state: "cancelled", detail: "scheduled wake expired" });
          await publishTerminalResponseText({ finalText: "", delivery: "skip" });
          return { status: "return", value: undefined } as const;
        }

        const isAnswerUnsent =
          failure.failureKind === "event-bus-unavailable" || failure.outputTransportFailed;
        if (hasFinishedAnswer && isAnswerUnsent) {
          shouldTerminalizeRequest = false;
          logger.error(
            "finished answer waits until its request is taken up again",
            formatBridgeTaggedErrorForLog(failure, {
              requestId: headers.request_id,
              sessionId: headers.session_id,
            }),
          );
          return { status: "return", value: undefined } as const;
        }

        if (failure.failureKind === "pre-agent-cancelled") {
          requestTerminalKind = "cancelled";
          if (liveParentSession) {
            await captureBusAgentRunnerOperation("cancel deferred subagents", () =>
              liveParentSession?.cancelAll("parent request cancelled"),
            );
          }
          const finalText = "Cancelled.";
          if (next.recovery) await saveUnfinishedRun(finalText);
          await publishCurrentLifecycle({
            state: "cancelled",
            detail: "cancelled by interrupt",
            output: finalText,
          });
          await publishTerminalResponseText({ finalText, adds: true });
          return { status: "return", value: undefined } as const;
        }

        if (interactiveHasExpired()) {
          await expireQueuedControls(state, next);
          const interrupted = recordInterruptedWork({
            requestId: next.requestId,
            sessionId,
            answers: params.answers,
            store: params.durableWorkflowStore,
            jobs: params.jobs,
            read: liveParentSession?.listRead() ?? [],
          });
          if (interrupted.isErr()) return leaveAccepted(interrupted.error);
          await liveParentSession?.cancelAll("parent request expired");
          const recorded = params.answers?.recordDisruption?.(
            sessionId,
            `expired:${next.requestDeliveryId}`,
            interruption(next, state.activeRun?.lastProgressAt ?? queuedAt),
          );
          if (recorded?.isErr()) return leaveAccepted(recorded.error);
        } else if (disruptions.hasUnreadRestart()) {
          const recorded = recordFailedRecovery(next, params.answers);
          if (recorded?.isErr()) return leaveAccepted(recorded.error);
        }
        const expiryText =
          next.journalHandle || state.activeRun?.started
            ? INTERRUPTED_TURN_TEXT
            : EXPIRED_INPUT_TEXT;
        const rawMsg = next.expired ? expiryText : failure.displayMessage;
        const msg = maybeAppendWarningSummaryToUnclearError(
          rawMsg,
          summarizeCallWarnings(streamWarnings),
        );

        await saveUnfinishedRun(`Error: ${msg}`);

        failureDetail = msg;

        const announced = await captureBusAgentRunnerOperation("failed run lifecycle", () =>
          publishCurrentLifecycle({
            state: "failed",
            detail: msg,
            output: `Error: ${msg}`,
            usage: runStats.totalUsage
              ? {
                  inputTokens: runStats.totalUsage.inputTokens ?? 0,
                  outputTokens: runStats.totalUsage.outputTokens ?? 0,
                  totalTokens: runStats.totalUsage.totalTokens ?? 0,
                }
              : undefined,
          }),
        );
        if (announced.isErr()) {
          if (resultUnstored) return leaveAccepted(announced.error);
          return signalBusAgentRunnerHostFailure(announced.error);
        }
        await publishTerminalResponseText({
          finalText: `Error: ${msg}`,
          adds: true,
        });

        const projectedError: BusAgentRunnerErrorProjection = {
          message: failure.message,
          details: failure.details,
        };
        const failedDurationMs = Date.now() - runStartedAt;
        const failedSurface = isHeartbeatSessionId(headers.session_id)
          ? "heartbeat"
          : (headers.request_client ?? "unknown");
        const latestModelView = getActiveAgent()?.getLatestModelView();
        let telemetryFailureSource = failedSurface;
        if (next.recovery) telemetryFailureSource = "wal-recovery";
        else if (completedCompactionCount > 0) telemetryFailureSource = "compaction";
        emitTelemetryAgentRun({
          status: "failed",
          durationMs: failedDurationMs,
          provider: resolvedProviderName,
          modelId: resolvedModelId,
          modelSpec: resolvedModelSpec,
          estimatedCostUsd: roundEstimatedCostUsdTotal,
          errorTag: failure.causeTag ?? failure._tag,
          statusCode: projectedError.details?.statusCode,
        });
        const failedTransport = resolveTelemetryTransport(resolvedProviderName);
        captureTelemetryError({
          module: "surface:bus-agent-runner",
          event: "agent run failed",
          errorTag: failure.causeTag ?? failure._tag,
          errorName: failure.errorName,
          errorCode: failure.errorCode,
          errorStack: failure.errorStack,
          requestId: headers.request_id,
          sessionId: headers.session_id,
          runId: workflowHint?.runId,
          provider: resolvedProviderName,
          transport: failedTransport,
          surface: failedSurface,
          durationMs: failedDurationMs,
          aiError: projectedError.details,
          rawErrorMessage: projectedError.message,
          ...(latestModelView
            ? {
                transcriptContext: {
                  messages: latestModelView.messages,
                  preProjectionMessages: latestModelView.preProjectionMessages,
                  target: {
                    provider: resolvedProviderName,
                    transport: failedTransport,
                    routed:
                      resolvedProviderName === "openrouter" || resolvedProviderName === "vercel",
                  },
                  provenance: {
                    source: telemetryFailureSource,
                    compacted: completedCompactionCount > 0 || transcriptHasCompactionCheckpoint,
                    didSwitchModel: telemetryDidSwitchModel,
                    step: latestModelView.step,
                    ...(latestModelView.wireContext ? latestModelView.wireContext : {}),
                  },
                },
              }
            : {}),
        });
        logger.error(
          "agent run failed",
          formatBridgeLogContext({
            requestId: headers.request_id,
            sessionId: headers.session_id,
            durationMs: Date.now() - runStartedAt,
            model: resolvedModelLabel,
            ...projectedError.details,
            errorMessage: projectedError.message,
          }),
        );
      }

      return { status: "continue" } as const;
    })();
    // A panic can also come while the failure of the run is handled. The request must then stay accepted.
    const watched = captureBusAgentRunnerOperation(
      "agent run handling",
      () => handled,
      (panic) => {
        terminalPanic ??= panic;
      },
    );
    /** The next start goes on with a run that a stop has left behind, so nothing of its request ends here. */
    const isLeftBehind = (): boolean => state.activeRun?.checkpointWriter.abandoned === true;
    const endsRequest = (): boolean =>
      !terminalPanic && shouldTerminalizeRequest && !isLeftBehind();
    const ended = await watched.finally(async () => {
      level1ToolsetsClosed = true;
      if (isLeftBehind()) preserveWorkflowClaim = true;
      const cleanupCoreNamedRuntime = getCoreNamedClaudeRuntime();
      const cleanupCorePrimaryRuntime = getCorePrimaryClaudeRuntime();
      const cleanupClaudeCodeRun = getClaudeCodeRun();
      const unconsumedControls = terminalPanic ? [] : takeUnconsumedControls(state);
      if (next.identityOwner) requestMessageCache.releaseOwner(next.identityOwner);
      if (terminalPanic) {
        rejectPreAgentCancellation = null;
        const terminalCleanups: BusAgentRunnerTerminalCleanup[] = [];
        if (workflowClaimTimer) {
          const timer = workflowClaimTimer;
          terminalCleanups.push({
            label: "workflow-claim-timer-clear",
            run: () => clearInterval(timer),
          });
        }
        if (params.expireControlCapability) {
          const expireControlCapability = params.expireControlCapability;
          terminalCleanups.push({
            label: "control-capability-expire",
            run: () => expireControlCapability(next.requestId),
          });
        }
        if (workflowHint && !preserveWorkflowClaim && params.durableWorkflowStore) {
          const durableWorkflowStore = params.durableWorkflowStore;
          const dispatchEpoch = workflowHint.dispatchEpoch;
          terminalCleanups.push({
            label: "workflow-request-expire",
            run: () => {
              durableWorkflowStore.expireWorkflowRequest(next.requestId, Date.now(), {
                ownerId: workflowRunnerOwnerId,
                dispatchEpoch,
              });
            },
          });
        }
        if (runIdleWatchdog) {
          const watchdog = runIdleWatchdog;
          terminalCleanups.push({
            label: "run-idle-watchdog-stop",
            run: () => watchdog.stop(),
          });
        }
        terminalCleanups.push(
          { label: "agent-unsubscribe", run: unsubscribe },
          { label: "compaction-unsubscribe", run: unsubscribeCompaction },
          {
            label: "output-publisher-drain",
            run: () => outputPublisher.drain(),
          },
        );
        if (cleanupCoreNamedRuntime) {
          const runtime = cleanupCoreNamedRuntime;
          terminalCleanups.push({
            label: "core-named-retire",
            run: () => runtime.retireAtRunEnd(),
          });
        }
        if (cleanupCorePrimaryRuntime) {
          const runtime = cleanupCorePrimaryRuntime;
          terminalCleanups.push({
            label: "core-primary-retire",
            run: () => runtime.retireAtRunEnd(),
          });
        }
        if (cleanupClaudeCodeRun) {
          const run = cleanupClaudeCodeRun;
          terminalCleanups.push({
            label: "claude-dispose",
            run: () => run.dispose(),
          });
        }
        for (const release of level1ToolsetReleases) {
          terminalCleanups.push({
            label: "level1-toolset-release",
            run: () => releaseLevel1Toolset(release),
          });
        }
        if (liveParentSession) {
          const session = liveParentSession;
          terminalCleanups.push({
            label: "live-close",
            run: () => session.close(),
          });
        }
        stopQuestionNotifications?.();
        stopJobNotifications?.();
        if (params.questions && !canRestoreQuestions)
          terminalCleanups.push({
            label: "questions-cancel",
            run: () => params.questions!.cancelRequest(next.requestId),
          });
        const cleanupBatch = startBusAgentRunnerTerminalCleanup(terminalCleanups);
        terminalCleanupOperations = [...terminalCleanupOperations, ...cleanupBatch.operations];
        terminalCleanupCompletion = terminalCleanupCompletion
          ? Promise.all([terminalCleanupCompletion, cleanupBatch.completion]).then(() => undefined)
          : cleanupBatch.completion;
      } else {
        if (workflowClaimTimer) clearInterval(workflowClaimTimer);
        if (controlCapability) params.expireControlCapability?.(next.requestId);
        if (workflowHint && !preserveWorkflowClaim) {
          params.durableWorkflowStore?.expireWorkflowRequest(next.requestId, Date.now(), {
            ownerId: workflowRunnerOwnerId,
            dispatchEpoch: workflowHint.dispatchEpoch,
          });
        }
        runIdleWatchdog?.stop();
        rejectPreAgentCancellation = null;
        unsubscribe();
        unsubscribeCompaction();
        await outputPublisher.drain();
        if (cleanupCoreNamedRuntime) {
          const runtime = cleanupCoreNamedRuntime;
          const retired = await captureBusAgentRunnerOperation(
            "Core named Claude runtime retirement",
            () => runtime.retireAtRunEnd(),
          );
          retired.match({
            ok: () => undefined,
            err: (error) => {
              logger.warn(
                "failed to retire Core named Claude runtime",
                formatBridgeTaggedErrorForLog(error, {
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                }),
              );
            },
          });
        }
        if (cleanupCorePrimaryRuntime) {
          const runtime = cleanupCorePrimaryRuntime;
          const retired = await captureBusAgentRunnerOperation(
            "Core primary Claude runtime retirement",
            () => runtime.retireAtRunEnd(),
          );
          retired.match({
            ok: () => undefined,
            err: (error) => {
              logger.warn(
                "failed to retire Core primary Claude runtime",
                formatBridgeTaggedErrorForLog(error, {
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                }),
              );
            },
          });
        }
        if (cleanupClaudeCodeRun) {
          const run = cleanupClaudeCodeRun;
          const disposed = await captureBusAgentRunnerOperation("Claude Code run disposal", () =>
            run.dispose(),
          );
          disposed.match({
            ok: () => undefined,
            err: (error) => {
              logger.warn(
                "failed to dispose Claude Code run resources",
                formatBridgeTaggedErrorForLog(error, {
                  requestId: headers.request_id,
                  sessionId: headers.session_id,
                }),
              );
            },
          });
        }
        await liveParentSession?.close();
        params.toolResultArtifacts?.endSteps(next.requestId);
        stopQuestionNotifications?.();
        stopJobNotifications?.();
        if (endsRequest() || !canRestoreQuestions)
          await params.questions?.cancelRequest(next.requestId);
        await Promise.all([...level1ToolsetReleases].map(releaseLevel1Toolset));
      }
      if (endsRequest()) await publishNativeTerminal(requestTerminalKind);
      switch (
        unconsumedControlDisposition({
          terminalPanic: terminalPanic !== null,
          terminalized: endsRequest(),
          cancelled: cancelledByRequestId.has(headers.request_id),
          expired: next.expired,
          workflowRequest: workflowHint !== null,
        })
      ) {
        case "requeue":
          requeueUnconsumedControls(state, unconsumedControls);
          break;
        case "abandon":
          await abandonUnconsumedControls(state, unconsumedControls);
          break;
        case "cancel":
          endUnconsumedControls(state, unconsumedControls, {
            kind: "cancelled",
            code: "cancelled-while-queued",
          });
          break;
        case "expire":
          requeueUnconsumedControls(state, unconsumedControls.filter(handsOffSchedule));
          endUnconsumedControls(
            state,
            unconsumedControls.filter((entry) => !handsOffSchedule(entry)),
            {
              kind: "abandoned",
              code: "target-expired",
            },
          );
          break;
        case "release":
          releaseControlOwners(unconsumedControls);
          break;
      }
      if (endsRequest()) failUnreadJoinedDeliveries(state, requestTerminalKind);
      const terminalSurfaceWriteSatisfied =
        !terminalSurfaceWriteAttempted || terminalSurfaceWriteInitiated;
      if (terminalSurfaceWriteSatisfied) markActiveRunTerminal();
      if (terminalMarkerOperation) {
        await terminalMarkerOperation;
      } else if (state.activeRun) {
        await flushRunCheckpointWriter(state.activeRun);
      }
      const taken = state.activeRun?.retainedRequestDeliveries;
      const retained = {
        *[Symbol.iterator]() {
          for (const [requestDeliveryId, outcome] of taken ?? [])
            yield { requestDeliveryId, outcome };
        },
      };
      const { nativeExecution } = params;
      const { requestDeliveryId } = next;
      const rememberNews = news.capture();
      const isEnd = endsRequest();
      const leftBehind = isLeftBehind();
      let isEndStored = isEnd && !(requestDeliveryId && params.requestDelivery);
      if (isEnd && terminalSurfaceWriteSatisfied) {
        isEndStored = await requestEnds.end({
          requestId: next.requestId,
          sessionId,
          requestDeliveryId,
          outcome: {
            kind: requestTerminalKind,
            ...(next.expired ? { code: "interactive-expired" } : {}),
            ...(wakeExpired ? { code: "schedule-expired" } : {}),
          },
          retained,
          finalReplayDeadline: finalReplayDeadline(),
          onStored: rememberNews,
          ...(next.requestClient === "native" && requestDeliveryId && nativeExecution
            ? {
                settleNative: () =>
                  nativeExecution.settled(
                    { requestId: next.requestId, requestDeliveryId, sessionId, raw: next.raw },
                    requestTerminalKind,
                  ),
              }
            : {}),
        });
      } else {
        if (!terminalPanic && isEndStored) rememberNews();
        if (requestDeliveryId) onRequestSettled(requestDeliveryId);
        for (const input of retained) onRequestSettled(input.requestDeliveryId);
      }
      releaseSession(state);
      cancelledByRequestId.delete(headers.request_id);
      shutdownAbortRequestIds.delete(headers.request_id);
      if (!terminalPanic && isEndStored && failureDetail !== null) {
        const detail = failureDetail;
        const cancelled = await captureBusAgentRunnerOperation(
          "subagent cancellation after parent failure",
          () => liveParentSession?.cancelAll(`parent run failed: ${detail}`),
        );
        if (cancelled.isErr()) {
          logger.warn(
            "failed to cancel deferred subagents after parent failure",
            formatBridgeTaggedErrorForLog(cancelled.error, {
              requestId: headers.request_id,
              sessionId: headers.session_id,
            }),
          );
        }
      }
      if (!terminalPanic && isEnd) {
        await params.jobs?.onRunSettled({
          requestId: next.requestId,
          sessionId: next.sessionId,
          isPrimary: runProfile === "primary",
        });
      }
      if (!terminalPanic && !leftBehind) {
        startSessionQueueDrain(sessionId, state);
      }
    });
    const outcome = unwrapOrSignalHostFailure(ended);
    if (outcome.status === "return") return outcome.value;
  }

  function getActiveLevel1Work(): readonly AgentRunnerActiveWork[] {
    const now = Date.now();
    const active: AgentRunnerActiveWork[] = [];
    for (const state of bySession.values()) {
      const run = state.activeRun;
      if (!run) continue;
      const tools = [...run.activeTools.entries()].map(([toolCallId, tool]) => ({
        toolCallId,
        toolName: tool.toolName,
        ageMs: Math.max(0, now - tool.startedAt),
      }));
      let phase: AgentRunnerActiveWork["phase"] = "preparing";
      if (tools.length > 0) {
        phase = "tool";
      } else if (run.started) {
        phase = "model";
      }
      active.push({
        requestId: run.requestId,
        requestClient: run.requestClient,
        runProfile: run.runProfile,
        phase,
        runAgeMs: Math.max(0, now - run.startedAt),
        tools,
      });
    }
    return active;
  }

  function validateNativeRequest(
    request: NativeRunnerRequest,
  ): ReturnType<NativeRunnerLifecycle["validate"]> {
    if (!params.nativeExecution)
      return Result.err(nativeFailure("forbidden", "Native request admission is unavailable"));
    if (nativeBlockedSessions.has(request.sessionId))
      return Result.err(nativeFailure("conflict", "Native session mutation is in progress"));
    return params.nativeExecution.validate(request);
  }

  function validateQueuedNativeRequest(entry: Enqueued): ReturnType<typeof validateNativeRequest> {
    return validateNativeRequest({
      requestId: entry.requestId,
      requestDeliveryId: entry.requestDeliveryId ?? "",
      sessionId: entry.sessionId,
      raw: entry.raw,
    });
  }

  async function rejectNativeDelivery(
    requestDeliveryId: string,
    cause: Error,
  ): Promise<ResultType<void, BusAgentRunnerDeliveryError>> {
    if (!params.requestDelivery) return Result.ok(undefined);
    const terminalized = await params.requestDelivery.terminalize({
      requestDeliveryId,
      outcome: NATIVE_REJECTION,
      transportCommitRequired: true,
    });
    const rejection = await Result.gen(async function* () {
      yield* terminalized;
      if (params.nativeExecution?.rejected)
        yield* Result.await(params.nativeExecution.rejected(requestDeliveryId));
      return Result.ok(undefined);
    });
    return rejection.mapError(
      (error) => new BusAgentRunnerIntakeFailed({ cause: error, message: cause.message }),
    );
  }

  function holdsRequestDelivery(requestDeliveryId: string): boolean {
    if (requestEnds.holds(requestDeliveryId)) return true;
    for (const state of bySession.values()) {
      if (
        state.activeRun?.requestDeliveryId === requestDeliveryId ||
        state.activeRun?.retainedRequestDeliveries.has(requestDeliveryId) ||
        state.queue.some(
          (entry) =>
            entry.requestDeliveryId === requestDeliveryId ||
            entry.retainedRequestDeliveries?.some(
              (retained) => retained.requestDeliveryId === requestDeliveryId,
            ),
        )
      ) {
        return true;
      }
    }
    return false;
  }

  /** While a run starts or ends, what it took from the queue may be known to nobody else. */
  function isSessionInTransition(sessionId: string): boolean {
    if (nativeBlockedSessions.has(sessionId) || sessionControlOperations.has(sessionId))
      return true;
    const state = bySession.get(sessionId);
    return state?.running === true && state.activeRun?.acceptsInput !== true;
  }

  /** Those of the accepted deliveries that no queue, run, handler or repeated end holds. */
  function unheldDeliveries(
    accepted: readonly { readonly requestDeliveryId: string; readonly sessionId: string }[],
  ): readonly string[] {
    if (!runnerActivated || draining || stopped || terminalPanic) return [];
    const attempted = new Set(
      [...queueLifecycleAttempts.values()].map(
        ({ acceptedRecord }) => acceptedRecord?.requestDeliveryId,
      ),
    );
    return accepted.flatMap(({ requestDeliveryId, sessionId }) =>
      intakes.has(requestDeliveryId) ||
      endingIntakes.has(requestDeliveryId) ||
      attempted.has(requestDeliveryId) ||
      holdsRequestDelivery(requestDeliveryId) ||
      isSessionInTransition(sessionId)
        ? []
        : [requestDeliveryId],
    );
  }

  /** Why the native store does not wait for this request any more, for example because its user has stopped it. */
  function staleNativeRequest(request: NativeRunnerRequest): NativeStoreFailure | null {
    return validateNativeRequest(request).match({
      ok: () => null,
      err: (error) => (NativeStoreFailure.is(error) && error.code === "stale" ? error : null),
    });
  }

  /** A lease can be redelivered while maintenance is reporting the same damaged request. */
  function shareIntakeEnd(requestDeliveryId: string, finish: () => IntakeEnd): IntakeEnd {
    const current = endingIntakes.get(requestDeliveryId);
    if (current) return current;
    const ending = checkAndEndIntake(requestDeliveryId, finish).finally(() =>
      endingIntakes.delete(requestDeliveryId),
    );
    endingIntakes.set(requestDeliveryId, ending);
    return ending;
  }

  async function checkAndEndIntake(requestDeliveryId: string, finish: () => IntakeEnd): IntakeEnd {
    const { requestDelivery } = params;
    const ended = await retryTemporary(
      storageRetries.fork(),
      async () => {
        if (!requestDelivery) return Result.ok(false);
        // Only terminal rows have an outcome to decode. A missing row cannot be ended either.
        return requestDelivery
          .hasEnded(requestDeliveryId)
          .tryRecover((error) =>
            error._tag === "RequestDeliveryNotFound" || error._tag === "RequestDeliveryCodecFailure"
              ? Result.ok(true)
              : Result.err(error),
          );
      },
      () => 0,
    );
    if (ended.isErr())
      return Result.err(
        new BusAgentRunnerIntakeFailed({
          cause: ended.error,
          message: "Could not check whether the request already ended",
        }),
      );
    if (ended.value) return Result.ok(undefined);
    // A stop can hold a native request before it has ever been accepted.
    if (requestEnds.holds(requestDeliveryId))
      return Result.err(
        new BusAgentRunnerIntakeFailed({
          cause: undefined,
          message: "The request end has not been stored yet",
        }),
      );
    if (holdsRequestDelivery(requestDeliveryId)) return Result.ok(undefined);
    if (draining)
      return Result.err(
        new BusAgentRunnerRecoveryStopped({
          message: "The agent runner stopped before it could end a failed intake",
        }),
      );
    return finish();
  }

  /** Ends a request that intake could not take in and that the bus will not deliver again. */
  function endFailedIntake(
    msg: CmdRequestMessage,
    error: BusAgentRunnerIntakeFailed,
    source?: "dead-letter" | "record-damaged",
  ): IntakeEnd {
    abandonQueueLifecycleAttempt(msg.id);
    const requestId = msg.headers?.request_id;
    if (requestId)
      requestMessageCache.finishDelivery({ requestId, eventId: msg.id, disposition: "release" });
    return shareIntakeEnd(msg.data.requestDeliveryId, () => finishFailedIntake(msg, error, source));
  }

  async function finishFailedIntake(
    msg: CmdRequestMessage,
    error: BusAgentRunnerIntakeFailed,
    source?: "dead-letter" | "record-damaged",
  ): IntakeEnd {
    const requestId = msg.headers?.request_id;
    const sessionId = msg.headers?.session_id;
    if (!requestId || !sessionId) return Result.err(error);
    const requestDeliveryId = msg.data.requestDeliveryId;
    const context = { requestId, sessionId, requestDeliveryId };
    const kind = failedIntakeKind(msg, requestId, sessionId);
    const native = msg.headers?.request_client === "native";
    const nativeRequest = {
      requestId,
      requestDeliveryId,
      sessionId,
      raw: preserveAgentRunnerRaw(msg),
    };
    const stopped = native && kind === "request" ? staleNativeRequest(nativeRequest) : null;
    if (stopped) return rejectNativeDelivery(requestDeliveryId, stopped);
    logger.error("request intake failed", formatBridgeTaggedErrorForLog(error, context));
    const headers = {
      ...msg.headers,
      request_id: requestId,
      session_id: sessionId,
      request_client: msg.headers?.request_client ?? "unknown",
    };
    const nativeError =
      native && kind === "request" ? await publishNativeIntakeFailure(nativeRequest) : null;
    // This failure also stops Core, and the next start reports the request again.
    if (nativeError?.causeTag === "NativeOutputPublishFailed") {
      return Result.err(
        new BusAgentRunnerRecoveryStopped({
          message: "The native output stopped before it could show a failed request",
        }),
      );
    }
    const notice = await retryTemporary(
      storageRetries.fork(),
      async () => prepareIntakeNotice(msg, headers, kind),
      () => 0,
    );
    if (notice.isErr())
      return Result.err(
        new BusAgentRunnerIntakeFailed({
          cause: notice.error,
          message: "Could not store the request intake failure notice",
        }),
      );
    const announced = await captureBusAgentRunnerOperation("request intake failure notice", () =>
      announceFailedIntake(msg, headers, kind, notice.value),
    );
    const announceError = announced.match({ ok: () => null, err: (failure) => failure });
    if (announceError) {
      logger.error(
        "request intake failure notice failed",
        formatBridgeTaggedErrorForLog(announceError, context),
      );
      if (announceError.failureKind === "event-bus-unavailable") {
        return Result.err(
          new BusAgentRunnerRecoveryStopped({
            message: "Core stopped before it could tell of a failed request",
          }),
        );
      }
      if (source !== "dead-letter" || draining) return Result.err(error);
    }

    if (!parseWorkflowRequestHintFromRaw(nativeRequest.raw)) {
      const saved = await rememberFailedChildInput(requestId, requestDeliveryId);
      if (saved.isErr()) return saved;
    }

    // An abandoned native steer continues as a follow-up when its run ends.
    const settleNative =
      native && kind === "request"
        ? async () =>
            (await params.nativeExecution?.settled(nativeRequest, "failed")) ?? Result.ok(undefined)
        : undefined;
    return storeIntakeEnd({
      ...context,
      outcome: {
        kind: kind === "request" ? "failed" : "abandoned",
        code: source === "record-damaged" ? "record-damaged" : "intake-failed",
      },
      settleNative,
    });
  }

  /** Before admission there is no accepted work to resume after a crash. The bus still owns this request. */
  async function storeIntakeEnd(
    end: RequestEnd & { readonly requestDeliveryId: string },
  ): IntakeEnd {
    const stored = await retryTemporary(
      storageRetries.fork(),
      () => requestEnds.store(end),
      () => 0,
    );
    return stored
      .map(() => onRequestSettled(end.requestDeliveryId))
      .mapError(
        (cause) =>
          new BusAgentRunnerIntakeFailed({
            cause,
            message: "Could not store the end of a failed intake",
          }),
      );
  }

  /** Ends a request that the bus gave up on while Core could not end it, for example after repeated crashes. */
  async function endDeadLetteredRequest(
    record: PreparedRequestDelivery<CorePreparedRequestEnvelope>,
    streamId: string,
  ): IntakeEnd {
    // Resumed runs come first. Without them, input for one of them would look like a request of its own.
    if ((await runnerActivation) === "stopped") {
      return Result.err(
        new BusAgentRunnerRecoveryStopped({
          message: "Paused agent recovery stopped before it could end a dead-lettered request",
        }),
      );
    }
    const message: CmdRequestMessage = {
      id: streamId,
      topic: "cmd.request",
      type: lilacEventTypes.CmdRequestMessage,
      ts: record.createdAt,
      key: record.requestId,
      headers: record.envelope.headers,
      data: record.envelope.data,
    };
    return endFailedIntake(
      message,
      new BusAgentRunnerIntakeFailed({
        cause: undefined,
        message: "Request delivery stopped after its last attempt",
      }),
      "dead-letter",
    );
  }

  /** Ends a request that no attempt can read again, and tells whoever the record, the ID or the workflow names. */
  async function endDamagedRequest(
    request: DamagedRequestDelivery,
  ): Promise<ResultType<void, Error>> {
    const { requestDeliveryId } = request;
    const dispatch =
      params.durableWorkflowStore?.getWorkflowRequestDispatchOfPrompt(request) ?? Result.ok(null);
    // Once the request has ended, nothing would tell the workflow any more.
    const workflow = dispatch.tryRecover((error) =>
      DurableWorkflowSqliteDriverFailure.is(error) ? Result.err(error) : Result.ok(null),
    );
    if (workflow.isErr()) return Result.err(workflow.error);
    const message = messageOfDamagedRequest(request, workflow.value);
    if (message) {
      return endFailedIntake(
        message,
        new BusAgentRunnerIntakeFailed({
          cause: request.error,
          message: "The stored request cannot be decoded",
        }),
        "record-damaged",
      );
    }
    return shareIntakeEnd(requestDeliveryId, () => endUnroutableRequest(request));
  }

  function rememberExpiredChildInput(
    entry: Pick<Enqueued, "requestId" | "requestDeliveryId" | "raw">,
  ): ResultType<void, BusAgentRunnerOperationFailed> {
    const { durableWorkflowStore, answers } = params;
    if (!entry.requestDeliveryId || !durableWorkflowStore || !answers?.recordDisruption)
      return Result.ok(undefined);
    if (!parseRequestControlFromRaw(entry.raw).autoFollowUp) return Result.ok(undefined);
    return recordFailedChildInput(
      durableWorkflowStore,
      answers,
      entry.requestId,
      entry.requestDeliveryId,
      "expired",
    ).mapError(
      (cause) =>
        new BusAgentRunnerOperationFailed({
          cause,
          failureKind: "storage-unavailable",
          displayMessage: cause.message,
          message: "Could not store the expired child input notice",
        }),
    );
  }

  async function rememberFailedChildInput(requestId: string, deliveryId: string): IntakeEnd {
    const { durableWorkflowStore, answers } = params;
    if (!requestId.startsWith("wfr:") || !durableWorkflowStore || !answers?.recordDisruption)
      return Result.ok(undefined);
    const recorded = await retryTemporary(
      storageRetries.fork(),
      async () =>
        recordFailedChildInput(durableWorkflowStore, answers, requestId, deliveryId, "intake"),
      () => 0,
    );
    return recorded.mapError(
      (cause) =>
        new BusAgentRunnerIntakeFailed({
          cause,
          message: "Could not store the failed child input notice",
        }),
    );
  }

  async function endUnroutableRequest(request: DamagedRequestDelivery): IntakeEnd {
    const { requestDeliveryId, requestId } = request;
    logger.error(
      "damaged request ended without a notice, because nothing names its user",
      formatBridgeTaggedErrorForLog(request.error, { requestId, requestDeliveryId }),
    );
    const saved = await rememberFailedChildInput(requestId, requestDeliveryId);
    if (saved.isErr()) return saved;
    const settleNative = params.nativeExecution?.rejected;
    return storeIntakeEnd({
      requestId,
      sessionId: "",
      requestDeliveryId,
      outcome: { kind: "failed", code: "record-damaged" },
      ...(settleNative ? { settleNative: () => settleNative(requestDeliveryId) } : {}),
    });
  }

  function failedIntakeKind(
    msg: CmdRequestMessage,
    requestId: string,
    sessionId: string,
  ): FailedIntakeKind {
    const state = bySession.get(sessionId);
    const joinsRequest =
      state?.activeRequestId === requestId ||
      state?.queue.some((entry) => entry.requestId === requestId) === true;
    if (joinsRequest) return "joining-input";
    const control = parseRequestControlFromRaw(preserveAgentRunnerRaw(msg));
    return control.requiresActive || control.cancel ? "unmatched-control" : "request";
  }

  type IntakeNotice = { readonly headers: AgentOutputHeaders; readonly run?: AnswerRun };

  /** A repeated attempt reports the same failure, even after losing the process that began it. */
  function prepareIntakeNotice(
    msg: CmdRequestMessage,
    headers: AgentOutputHeaders,
    kind: FailedIntakeKind,
  ): ResultType<IntakeNotice | null, Error> {
    const discord = headers.request_client === "discord";
    if (kind === "unmatched-control" || (kind === "joining-input" && !discord))
      return Result.ok({ headers });
    const { answers } = params;
    const own = kind === "joining-input" ? ownNoticeHeaders(msg, headers) : headers;
    if (!answers || (!discord && headers.request_client !== "github"))
      return Result.ok({ headers: own });
    const { requestDeliveryId } = msg.data;
    return Result.gen(function* () {
      const current = yield* answers.get(own.request_id);
      // A steer shares its request's ID. Its notice must leave the original answer intact.
      const separate = discord && current && current.requestDeliveryId !== requestDeliveryId;
      const target = separate ? ownNoticeHeaders(msg, own) : own;
      const prior = separate ? yield* answers.get(target.request_id) : current;
      if (prior?.requestDeliveryId === requestDeliveryId) {
        if (prior.settledRun >= prior.run) return Result.ok(null);
        return Result.ok({ headers: target, run: { run: prior.run, firstRun: prior.firstRun } });
      }
      const run = yield* answers.beginRun({
        requestId: target.request_id,
        platform: target.request_client,
        sessionId: target.session_id,
        requestDeliveryId,
        recovers: false,
        resumes: false,
        now: Date.now(),
      });
      return Result.ok({ headers: target, run });
    });
  }

  async function announceFailedIntake(
    msg: CmdRequestMessage,
    headers: AgentOutputHeaders,
    kind: FailedIntakeKind,
    prepared: IntakeNotice | null,
  ): Promise<void> {
    if (!prepared) return;
    switch (kind) {
      case "unmatched-control":
        return;
      case "joining-input": {
        // A failed state or a final text would end the request that this input joins.
        if (headers.request_client === "discord") {
          const notice = await beginFailedIntakeNotice(prepared);
          return notice.publishResponseText({ finalText: `Error: ${INTAKE_FAILED_TEXT}` });
        }
        const output = createAgentOutputPublisher({ bus, headers, reportFatalPanic });
        return output.publishToolCall({
          toolCallId: `intake:${msg.id}`,
          status: "end",
          display: INTAKE_FAILED_TEXT,
          ok: false,
          error: INTAKE_FAILED_TEXT,
        });
      }
      case "request": {
        const notice = await beginFailedIntakeNotice(prepared);
        await recordUnclaimedWorkflowEnd(
          {
            requestId: headers.request_id,
            sessionId: headers.session_id,
            requestClient: headers.request_client,
            raw: preserveAgentRunnerRaw(msg),
          },
          "failed",
          INTAKE_FAILED_TEXT,
        );
        await publishLifecycle({ bus, headers, state: "failed", detail: INTAKE_FAILED_TEXT });
        return notice.publishResponseText({ finalText: `Error: ${INTAKE_FAILED_TEXT}` });
      }
    }
  }

  async function beginFailedIntakeNotice({ headers, run }: IntakeNotice) {
    const output = createAgentOutputPublisher({ bus, headers, reportFatalPanic });
    await announceNumberedRun(run, output, headers);
    return output;
  }

  function ownNoticeHeaders(msg: CmdRequestMessage, headers: AgentOutputHeaders) {
    const messageRef = parseDiscordInputRefFromRaw(preserveAgentRunnerRaw(msg));
    const ownId = messageRef && formatDiscordMessageRequestId(messageRef);
    // A damaged record can leave out the message. The notice then replies to none.
    const isNamed = ownId !== null && ownId !== headers.request_id;
    return { ...headers, request_id: isNamed ? ownId : `req:${msg.data.requestDeliveryId}` };
  }

  /** After a restart, the engine knows of an end only by its receipt, also of one that came before the claim. */
  async function recordUnclaimedWorkflowEnd(
    request: Pick<Enqueued, "requestId" | "sessionId" | "requestClient" | "raw">,
    state: "resolved" | "failed" | "cancelled",
    detail?: string,
  ): Promise<void> {
    const store = params.durableWorkflowStore;
    const hint = parseWorkflowRequestHintFromRaw(request.raw);
    if (!store || !hint) return;
    const { requestId, sessionId, requestClient: platform } = request;
    const owned = { ...hint, requestId, ownerId: workflowRunnerOwnerId };
    if (!(await store.takeWorkflowRequest({ ...owned, sessionId, platform }))) return;
    await store.recordWorkflowRequestEnd({ ...owned, state, detail, now: Date.now() });
  }

  type AnsweredEntry = Pick<
    Enqueued,
    "requestId" | "sessionId" | "requestClient" | "requestDeliveryId" | "recovery" | "resumed"
  >;

  function beginAnswerRun(entry: AnsweredEntry): AnswerRun | undefined {
    if (entry.requestClient !== "discord" && entry.requestClient !== "github") return undefined;
    // Nothing takes back the output after a checkpoint of an older version, so only its order tells what counts.
    if (entry.recovery && entry.recovery.partialText === undefined) return undefined;
    const input = {
      requestId: entry.requestId,
      platform: entry.requestClient,
      sessionId: entry.sessionId,
      requestDeliveryId: entry.requestDeliveryId,
      recovers: entry.recovery !== undefined,
      resumes: entry.resumed === true,
      now: Date.now(),
    };
    return params.answers?.beginRun(input).match({
      ok: (run) => run,
      err: (error) => {
        logger.error(
          "answer run could not be stored",
          formatBridgeTaggedErrorForLog(error, {
            requestId: entry.requestId,
            sessionId: entry.sessionId,
          }),
        );
        const numbered = answerValueOr(params.answers?.numberUnstoredRun(input), undefined, logger);
        unstoredAnswers.set(entry.requestId, { ...input, isNumbered: numbered !== undefined });
        return numbered;
      },
    });
  }

  /**
   * Repeats what the store has refused when the run began. The relay takes a last text without a number for one that a
   * later run repeats, once the answer has had two runs.
   */
  async function numberLastText(
    requestId: string,
    output: ReturnType<typeof createAgentOutputPublisher>,
  ): Promise<void> {
    const { answers } = params;
    const unstored = unstoredAnswers.get(requestId);
    const goesOn = unstored?.recovers || unstored?.resumes;
    if (!answers || !unstored || !goesOn || cancelledByRequestId.has(requestId)) return;
    const begun = await retryTemporary(
      unstored.isNumbered ? RetryBudget.none() : storageRetries.fork(),
      async () => answers.beginRun(unstored),
      () => 0,
    );
    const answerRun = answerValueOr(begun, undefined, logger, requestId);
    if (!answerRun) return;
    output.beginRun(answerRun.run);
    unstoredAnswers.delete(requestId);
  }

  /** Once the request has ended, no start of Core would come back to an answer that is not stored. */
  function storeAnswerRun(requestId: string): ResultType<void, Error> {
    const unstored = unstoredAnswers.get(requestId);
    if (!unstored || !params.answers) return Result.ok(undefined);
    return params.answers.beginUnstoredRun(unstored).map(() => {
      unstoredAnswers.delete(requestId);
    });
  }

  function recoveredTextPhase({ recovery }: Enqueued): ReturnType<typeof openAIMessagePhase> {
    if (!recovery?.partialText) return undefined;
    return recovery.checkpointMessages.flatMap(assistantTextParts).at(-1)?.phase;
  }

  /** The relay shows nothing of an output before this. */
  async function announceNumberedRun(
    answerRun: AnswerRun | undefined,
    output: ReturnType<typeof createAgentOutputPublisher>,
    headers: Parameters<typeof createAgentOutputPublisher>[0]["headers"],
  ): Promise<void> {
    if (answerRun) output.beginRun(answerRun.run);
    const replied = await bus.publish(
      lilacEventTypes.EvtRequestReply,
      { ...answerRun },
      { headers },
    );
    unwrapOrSignalHostFailure(replied);
  }

  async function announceAnswerRun(
    entry: Enqueued,
    output: ReturnType<typeof createAgentOutputPublisher>,
    headers: Parameters<typeof createAgentOutputPublisher>[0]["headers"],
  ): Promise<void> {
    await announceNumberedRun(beginAnswerRun(entry), output, headers);
    const { recovery } = entry;
    // The output still has what the ended process published after its last checkpoint, and this run
    // writes that part again. A checkpoint of an older version does not tell how much it covers.
    if (entry.expired || !entry.resumed || (recovery && recovery.partialText === undefined)) return;
    const phase = recoveredTextPhase(entry);
    await output.publishTextReset({
      text: recovery?.partialText ?? "",
      ...(phase === undefined ? {} : { phase }),
    });
  }

  async function publishNativeIntakeFailure(
    request: NativeRunnerRequest,
    recovery?: Enqueued["recovery"],
  ): Promise<BusAgentRunnerOperationFailed | null> {
    const published = await captureBusAgentRunnerOperation(
      "native request intake failure notice",
      async () => {
        const output = params.createNativeOutput?.({
          getSafetyMode: () => undefined,
          requestId: request.requestId,
          sessionId: request.sessionId,
          requestClient: "native",
          raw: preserveAgentRunnerRaw({ data: request }),
          recovering: recovery !== undefined,
          recoveryOutputFrontier: recovery?.nativeOutputFrontier,
          prompt: "",
        });
        if (!output) return;
        output.textStart({
          partId: "terminal",
          stepId: `${request.requestId}:step:0`,
          phase: "final_answer",
        });
        output.textDelta("terminal", `Error: ${INTAKE_FAILED_TEXT}`);
        const terminal = await output.terminal("failed");
        unwrapOrSignalHostFailure(terminal);
      },
    );
    const failure = published.match({ ok: () => null, err: (error) => error });
    if (!failure) return null;
    logger.error(
      "native request intake failure notice failed",
      formatBridgeTaggedErrorForLog(failure, {
        requestId: request.requestId,
        sessionId: request.sessionId,
      }),
    );
    return failure;
  }

  /** A message-specific cancel can withdraw a follow-up without stopping the run that would read it. */
  function retainCancelledInputs(entry: Enqueued, state: SessionQueue): void {
    for (const cancel of state.queue.filter(isCancelControlEntry)) {
      const control = parseRequestControlFromRaw(cancel.raw);
      if (!control.cancelQueued || !control.targetMessageId || reservedQueueEntries.has(cancel))
        continue;
      const target = control.targetMessageId;
      const cancelledInput = state.queue.filter(
        (input) =>
          input.requestId === entry.requestId &&
          isTargetedInput(input) &&
          !reservedQueueEntries.has(input) &&
          isRequestOfMessage(input.raw, target),
      );
      if (cancelledInput.length === 0) continue;
      removeQueuedEntriesByReference(state.queue, [cancel, ...cancelledInput]);
      retainRecoveredCancel(
        entry,
        { cancel, cancelledInput },
        state.activeRun ?? undefined,
        "queued-cancel-applied",
      );
    }
  }

  function retainRecoveredCancel(
    entry: Enqueued,
    { cancel, cancelledInput }: NonNullable<ReturnType<typeof takeRecoveredCancel>>,
    activeRun?: NonNullable<SessionQueue["activeRun"]>,
    code = "active-cancel-applied",
  ): void {
    const retained =
      activeRun?.retainedRequestDeliveries ??
      new Map(
        entry.retainedRequestDeliveries?.map(
          ({ requestDeliveryId, outcome }) => [requestDeliveryId, outcome] as const,
        ),
      );
    const retain = (
      requestDeliveryId: string | undefined,
      outcome: RequestDeliveryTerminalOutcome,
    ) => {
      if (requestDeliveryId && !retained.has(requestDeliveryId))
        retained.set(requestDeliveryId, outcome);
    };
    retain(cancel.requestDeliveryId, { kind: "completed", code });
    for (const input of cancelledInput)
      retain(input.requestDeliveryId, { kind: "cancelled", code: "cancelled-while-queued" });
    releaseControlOwners([cancel, ...cancelledInput]);
    if (activeRun) return;
    entry.retainedRequestDeliveries = [...retained].map(([requestDeliveryId, outcome]) => ({
      requestDeliveryId,
      outcome,
    }));
  }

  async function dropRecoveredCancel(entry: Enqueued): Promise<void> {
    releaseControlOwners([entry]);
    await requestEnds.end(
      endOfQueuedEntry(entry, { kind: "abandoned", code: "control-target-absent" }),
    );
  }

  /** Resolves to false when the user could not be told, so that another attempt or the next start does it. */
  async function failUnmaterializableEntry(entry: Enqueued, cause: Error): Promise<boolean> {
    const { requestId, requestDeliveryId, sessionId, raw } = entry;
    // Startup may restore a question before the runner can read the attachment that owns it.
    if (
      entry.resumed &&
      entry.requestClient === "discord" &&
      requestDeliveryId &&
      params.questions
    ) {
      const closed = await params.questions.cancelDeferredDelivery(requestId, requestDeliveryId);
      if (closed.isErr()) return false;
    }
    const recorded = recordFailedRecovery(entry, params.answers);
    if (recorded?.isErr()) return false;
    const context = { requestId, sessionId, requestDeliveryId };
    logger.error(
      "accepted request messages could not be materialized",
      formatBridgeTaggedErrorForLog(cause, context),
    );
    const nativeError =
      entry.requestClient === "native" && requestDeliveryId
        ? await publishNativeIntakeFailure(
            { requestId, requestDeliveryId, sessionId, raw },
            entry.recovery,
          )
        : null;
    if (nativeError) return false;
    const detail = "stored request messages could not be loaded";
    const announced = await captureBusAgentRunnerOperation(
      "accepted request failure notice",
      async () => {
        const headers = {
          request_id: requestId,
          session_id: sessionId,
          request_client: entry.requestClient,
        };
        const output = createAgentOutputPublisher({ bus, headers, reportFatalPanic });
        await announceAnswerRun(entry, output, headers);
        await recordUnclaimedWorkflowEnd(entry, "failed", detail);
        await publishLifecycle({ bus, headers, state: "failed", detail });
        await numberLastText(requestId, output);
        await output.publishResponseText({ finalText: `Error: ${INTAKE_FAILED_TEXT}`, adds: true });
      },
    );
    if (announced.isErr()) {
      logger.error(
        "accepted request failure notice failed",
        formatBridgeTaggedErrorForLog(announced.error, context),
      );
      if (draining || announced.error.failureKind === "event-bus-unavailable") return false;
    }
    releaseControlOwners([entry]);
    await requestEnds.end(
      endOfQueuedEntry(entry, { kind: "failed", code: "stored-message-materialization-failed" }),
    );
    return true;
  }

  /** Intake can still fail to read these, and would then end them as failed. */
  async function endUnreadNativeRequests(
    sessionId: string,
    stopped: readonly Pick<NativeRunnerRequest, "requestId" | "requestDeliveryId">[],
  ): Promise<void> {
    for (const { requestId, requestDeliveryId } of stopped) {
      const isDequeued =
        bySession.get(sessionId)?.dequeued?.requestDeliveryId === requestDeliveryId;
      if (isDequeued || holdsRequestDelivery(requestDeliveryId)) continue;
      await requestEnds.end({
        requestId,
        sessionId,
        requestDeliveryId,
        outcome: NATIVE_REJECTION,
        settleNative: rejectedNativeInput(requestDeliveryId),
      });
    }
  }

  async function cancelNativeSession(
    sessionId: string,
    stopped: readonly Pick<NativeRunnerRequest, "requestId" | "requestDeliveryId">[] = [],
  ): Promise<ResultType<void, Error>> {
    if (!sessionId.startsWith("native:"))
      return Result.err(new Error("Native cancellation requires a native session"));
    nativeBlockedSessions.add(sessionId);
    await endUnreadNativeRequests(sessionId, stopped);
    const state = bySession.get(sessionId);
    if (!state) {
      nativeBlockedSessions.delete(sessionId);
      return Result.ok(undefined);
    }
    const queued = state.queue.splice(0);
    for (const entry of queued) {
      await requestEnds.end(endOfQueuedEntry(entry, NATIVE_REJECTION));
      releaseControlOwners([entry]);
      reservedQueueEntries.delete(entry);
    }
    const parent = state.activeRun?.liveParent;
    if (state.activeRun) {
      state.activeRun.cancel();
      state.agent?.cancel();
    }
    const stoppedChildren = await captureBusAgentRunnerOperation("cancel native subagents", () =>
      parent?.cancelAll("parent request aborted"),
    );
    await Promise.allSettled(sessionDrainOperations.get(sessionId) ?? []);
    nativeBlockedSessions.delete(sessionId);
    return stoppedChildren;
  }

  function discardPausedRecoveredDelivery(requestDeliveryId: string): ResultType<void, Error> {
    for (const [sessionId, state] of bySession) {
      if (
        state.activeRun?.requestDeliveryId === requestDeliveryId ||
        state.activeRun?.retainedRequestDeliveries.has(requestDeliveryId)
      ) {
        return Result.err(
          new Error("A running recovery entry cannot be discarded before replay terminalization"),
        );
      }
      const retainedOwner = state.queue.find((entry) =>
        entry.retainedRequestDeliveries?.some(
          (retained) => retained.requestDeliveryId === requestDeliveryId,
        ),
      );
      if (retainedOwner) {
        return Result.err(
          new Error("A merged retained recovery delivery cannot be discarded independently"),
        );
      }
      const matches = state.queue.filter((entry) => entry.requestDeliveryId === requestDeliveryId);
      if (matches.some((entry) => reservedQueueEntries.has(entry))) {
        return Result.err(
          new Error("A reserved recovery entry cannot be discarded before replay terminalization"),
        );
      }
      if (matches.length === 0) continue;
      removeQueuedEntriesByReference(state.queue, matches);
      for (const entry of matches) {
        if (entry.identityOwner) requestMessageCache.releaseOwner(entry.identityOwner);
      }
      if (!state.running && state.queue.length === 0) bySession.delete(sessionId);
      return Result.ok(undefined);
    }
    return Result.ok(undefined);
  }

  function acceptedRequestMessage(
    record: AcceptedRequestDelivery<CoreAcceptedRequestWork>,
  ): CmdRequestMessage {
    return {
      id: record.publication?.streamId ?? `accepted:${record.requestDeliveryId}`,
      topic: "cmd.request",
      type: lilacEventTypes.CmdRequestMessage,
      ts: record.acceptedAt,
      key: record.work.requestId,
      headers: record.work.headers,
      data: record.work.data,
    };
  }

  function restoreAcceptedRequestIdentity(
    record: AcceptedRequestDelivery<CoreAcceptedRequestWork>,
  ):
    | {
        readonly identityOwner: RequestMessageCacheOwner;
        readonly projection: AuthenticatedRequestProjection;
        readonly turnOrigin: Enqueued["authenticatedOrigin"];
      }
    | undefined {
    const work = record.work;
    if (parseRequestControlFromRaw(preserveAgentRunnerRaw({ data: work.data })).cancel)
      return undefined;
    const message = acceptedRequestMessage(record);
    const eventId = message.id;
    const projected = (params.projectAuthenticatedRequest ?? projectAuthenticatedRequest)(message);
    const projectionError = projected.match<AuthenticatedRequestProjectionInvalid | undefined>({
      ok: () => undefined,
      err: (error) => error,
    });
    const externalProjection = projected.unwrapOr(undefined);
    if (!externalProjection) {
      logger.warn(
        "accepted request recovery identity restricted",
        formatBridgeLogContext({
          requestDeliveryId: record.requestDeliveryId,
          requestId: work.requestId,
          sessionId: work.sessionId,
          reason: projectionError ? "projection-invalid" : "projection-absent",
          errorTag: projectionError?.name,
        }),
      );
      return undefined;
    }

    const projection = projectDurableWorkflowRequestIdentity({
      projection: externalProjection,
      raw: preserveAgentRunnerRaw({ data: work.data }),
      store: params.durableWorkflowStore,
    });
    // A message that joins a request comes under the ID of that request, which names another message.
    const isProven =
      work.data.queue === "prompt"
        ? isPersistedRecoveryAuthenticatedRequestProjectionSemanticallyValid
        : isAuthenticatedRequestProjectionSemanticallyValid;
    if (!isProven(projection)) {
      logger.warn(
        "accepted request recovery identity restricted",
        formatBridgeLogContext({
          requestDeliveryId: record.requestDeliveryId,
          requestId: work.requestId,
          sessionId: work.sessionId,
          reason: "durable-proof-invalid",
        }),
      );
      return undefined;
    }

    const cached = requestMessageCache.cacheMessage(message, projection);
    if (cached.isErr()) {
      logger.warn(
        "accepted request recovery identity restricted",
        formatBridgeLogContext({
          requestDeliveryId: record.requestDeliveryId,
          requestId: work.requestId,
          sessionId: work.sessionId,
          reason: "cache-admission-failed",
          errorTag: cached.error.name,
        }),
      );
      return undefined;
    }
    const cachedProjection = cached.value;
    if (!cachedProjection) {
      requestMessageCache.finishDelivery({
        requestId: work.requestId,
        eventId,
        disposition: "release",
      });
      logger.warn(
        "accepted request recovery identity restricted",
        formatBridgeLogContext({
          requestDeliveryId: record.requestDeliveryId,
          requestId: work.requestId,
          sessionId: work.sessionId,
          reason: "cache-admission-empty",
        }),
      );
      return undefined;
    }

    const owner = requestMessageCache.acquireOwner(work.requestId);
    requestMessageCache.finishDelivery({
      requestId: work.requestId,
      eventId,
      disposition: "release",
    });
    if (owner.isErr()) {
      logger.warn(
        "accepted request recovery identity restricted",
        formatBridgeLogContext({
          requestDeliveryId: record.requestDeliveryId,
          requestId: work.requestId,
          sessionId: work.sessionId,
          reason: "cache-owner-failed",
          errorTag: owner.error.name,
        }),
      );
      return undefined;
    }
    // The request keeps its original principal, while the latest admitted steer owns the turn.
    return {
      identityOwner: owner.value,
      projection: cachedProjection,
      turnOrigin:
        work.data.queue === "prompt"
          ? cachedProjection.authenticatedOrigin
          : projection.authenticatedOrigin,
    };
  }

  /** Core stopped after it had started the follow-up and before it could store that. */
  async function endContinuedSteer(requestDeliveryId: string): Promise<ResultType<void, Error>> {
    const terminalized = await params.requestDelivery?.terminalize({
      requestDeliveryId,
      outcome: followUpOutcome("started", { kind: "completed", code: "continued-as-follow-up" }),
      transportCommitRequired: true,
    });
    return terminalized?.map(() => undefined) ?? Result.ok(undefined);
  }

  async function resumeAcceptedDelivery(
    record: AcceptedRequestDelivery<CoreAcceptedRequestWork>,
    recoveryHead?: AgentRunRecoveryHead,
  ): Promise<ResultType<void, Error>> {
    const ending = endingIntakes.get(record.requestDeliveryId);
    if (ending) return ending;
    const work = record.work;
    if (
      work.requestDeliveryId !== record.requestDeliveryId ||
      work.requestId !== record.requestId
    ) {
      return Result.err(
        new Error("Accepted request delivery identity does not match its durable work"),
      );
    }
    if (work.requestClient === "native") {
      const validated = validateNativeRequest({
        requestId: work.requestId,
        requestDeliveryId: work.requestDeliveryId,
        sessionId: work.sessionId,
        raw: preserveAgentRunnerRaw({ data: work.data }),
      });
      const refusal = validated.match({
        ok: () => null,
        err: (error) => (isNativeRefusal(error) ? error : null),
      });
      if (refusal) {
        logger.warn(
          "accepted native request is refused",
          formatBridgeTaggedErrorForLog(refusal, {
            requestId: work.requestId,
            sessionId: work.sessionId,
            requestDeliveryId: work.requestDeliveryId,
          }),
        );
        await requestEnds.end({
          requestId: work.requestId,
          sessionId: work.sessionId,
          requestDeliveryId: work.requestDeliveryId,
          outcome: NATIVE_REJECTION,
          retained: recoveryHead?.checkpoint?.retainedRequestDeliveries,
          settleNative: rejectedNativeInput(work.requestDeliveryId),
        });
        return Result.ok(undefined);
      }
    }
    if (recoveryHead?.state === "terminal") return Result.ok(undefined);
    if (holdsRequestDelivery(record.requestDeliveryId)) return Result.ok(undefined);
    const continued =
      (work.data.queue === "prompt"
        ? undefined
        : params.workflowSubagentDispatcher?.hasContinued(record.requestDeliveryId)) ??
      Result.ok(false);
    if (continued.isErr()) return Result.err(continued.error);
    if (continued.value) return endContinuedSteer(record.requestDeliveryId);
    const restoredIdentity = restoreAcceptedRequestIdentity(record);
    const restoredCurrentTurnUserId =
      recoveryHead?.checkpoint?.currentTurnUserId ?? restoredIdentity?.turnOrigin?.userId;
    const restoredCurrentTurnMessageRef = restoredTurnMessageRef(
      restoredIdentity?.turnOrigin,
      recoveryHead?.checkpoint,
    );
    const raw = preserveAgentRunnerRaw({ data: work.data });
    const acceptedCorePrimaryLineage = validateCorePrimaryLineageAtRunnerIntake({
      requestClient: work.requestClient,
      sessionId: work.sessionId,
      runProfile: parseSubagentMetaFromRaw(raw).profile,
      messages: work.data.messages,
      corePrimaryLineage: work.data.corePrimaryLineage,
      transcriptStore: params.transcriptStore,
    });
    const entry: Enqueued = {
      requestDeliveryId: record.requestDeliveryId,
      acceptedWork: work,
      restoredSafetyMode: restoredIdentity
        ? (work.safetyMode ?? (work.requestClient === "native" ? undefined : "restricted"))
        : "restricted",
      promptComposedTs: record.createdAt,
      clockOffset: Date.now() - performance.now(),
      promptMessageIds: getPromptMessageIdsFromRaw(raw),
      requestId: work.requestId,
      sessionId: work.sessionId,
      requestClient: work.requestClient,
      queue: work.data.queue,
      resumed: true,
      runPolicy: work.data.runPolicy ?? "normal",
      messages: [],
      storedMessages: [...work.data.messages],
      corePrimaryLineage:
        recoveryHead?.checkpoint?.corePrimaryLineage ?? acceptedCorePrimaryLineage,
      acceptedCorePrimaryLineage,
      modelOverride: work.data.modelOverride,
      raw,
      ...(restoredIdentity
        ? {
            identityOwner: restoredIdentity.identityOwner,
            ...(restoredIdentity.projection.authenticatedOrigin
              ? { authenticatedOrigin: restoredIdentity.projection.authenticatedOrigin }
              : {}),
            ...(restoredCurrentTurnUserId ? { currentTurnUserId: restoredCurrentTurnUserId } : {}),
            ...(restoredCurrentTurnMessageRef
              ? { currentTurnMessageRef: restoredCurrentTurnMessageRef }
              : {}),
            ...(restoredIdentity.projection.authenticatedOrigin?.userId
              ? {
                  acceptedCurrentTurnUserId: restoredIdentity.projection.authenticatedOrigin.userId,
                }
              : {}),
            verifiedIngress: restoredIdentity.projection.verifiedIngress,
          }
        : {}),
      ...(recoveryHead?.checkpoint
        ? {
            lastProgressAt: recoveryHead.checkpoint.lastProgressAt ?? recoveryHead.updatedAt,
            recovery: {
              checkpointMessages: [],
              partialText: recoveryHead.checkpoint.publishedText,
              nativeOutputFrontier: recoveryHead.checkpoint.nativeOutput,
              anthropicThinkingRepaired: recoveryHead.checkpoint.anthropicThinkingRepaired,
              finishedReply: recoveryHead.checkpoint.finishedReply,
              response: recoveryHead.checkpoint.response,
            },
            storedRecoveryCheckpoint: [...recoveryHead.checkpoint.messages],
            recoveryMcpImages: recoveryHead.checkpoint.mcpImages,
            questionResultIds: recoveryHead.checkpoint.questionResultIds,
            ...(recoveryHead.checkpoint.loadedCatalogIds
              ? {
                  loadedCatalogIds: [...recoveryHead.checkpoint.loadedCatalogIds],
                }
              : {}),
            ...(recoveryHead.previousCheckpoint
              ? {
                  previousRecoveryCheckpoint: recoveryHead.previousCheckpoint,
                  previousRecoveryCheckpointAt: recoveryHead.previousCheckpointAt,
                }
              : {}),
            retainedRequestDeliveries: recoveryHead.checkpoint.retainedRequestDeliveries,
          }
        : {}),
      ...(recoveryHead ? { journalHandle: recoveryHead.handle } : {}),
    };
    // The workflow engine starts before this runner is activated. It repeats a request without an owner.
    const workflowHint = parseWorkflowRequestHintFromRaw(raw);
    if (workflowHint) {
      params.durableWorkflowStore?.claimWorkflowRequest({
        requestId: work.requestId,
        dispatchEpoch: workflowHint.dispatchEpoch,
        ownerId: workflowRunnerOwnerId,
        now: Date.now(),
      });
    }
    const state = bySession.get(work.sessionId) ?? createSessionQueue(work.sessionId);
    enqueueResumed(state.queue, entry);
    bySession.set(work.sessionId, state);
    if (state.activeRun && state.dequeued && isCancelControlEntry(entry)) {
      const recovered = takeRecoveredCancel(state.dequeued, state.queue, reservedQueueEntries);
      if (!recovered) {
        retainCancelledInputs(state.dequeued, state);
        return Result.ok(undefined);
      }
      const run = state.activeRun;
      retainRecoveredCancel(state.dequeued, recovered, run);
      stopActiveRun(run, state.agent);
      return Result.ok(undefined);
    }
    if (runnerActivated && !state.running) {
      startSessionQueueDrain(work.sessionId, state, work.requestId);
    }
    return Result.ok(undefined);
  }

  await startSubscription();
  const activate = (): void => {
    activateRunnerAdmission();
    for (const [sessionId, state] of bySession) {
      if (!state.running && state.queue.length > 0) {
        startSessionQueueDrain(sessionId, state, state.queue[0]?.requestId);
      }
    }
  };

  return {
    activate,
    beginDrain,
    getActiveLevel1Work,
    resumeAcceptedDelivery,
    unheldDeliveries,
    discardPausedRecoveredDelivery,
    endDeadLetteredRequest,
    endDamagedRequest,
    cancelNativeSession,
    isSessionBusy(sessionId: string): boolean {
      const state = bySession.get(sessionId);
      return Boolean(state && (state.running || state.activeRun || state.queue.length > 0));
    },
    readSubagentSnapshot(sessionId: string, requestId: string, includeMessages = false) {
      const state = bySession.get(sessionId);
      const run = state?.activeRun;
      if (!run || run.requestId !== requestId || run.runProfile === "primary") return undefined;
      const tool = [...run.activeTools.values()].at(-1);
      const stream = state.agent?.state.streamMessage;
      const responding =
        typeof stream?.content === "string"
          ? stream.content.length > 0
          : stream?.content.at(-1)?.type === "text";
      return {
        messages: includeMessages
          ? [
              ...(state.agent?.state.messages ?? []),
              ...(state.agent?.state.streamMessage ? [state.agent.state.streamMessage] : []),
            ]
          : [],
        streaming: !!state.agent?.state.streamMessage,
        model: run.resolvedModelSpec ?? undefined,
        reasoning: run.resolvedReasoning,
        activeTools: [...run.activeTools].map(([toolCallId, tool]) => ({
          toolCallId,
          toolName: tool.toolName,
        })),
        title: tool?.toolName ?? (responding ? "Responding…" : "Thinking…"),
      };
    },
    /** Rejects with a drain's failure. */
    async waitForIdle(): Promise<void> {
      for (;;) {
        const pending = [...allSessionDrainOperations(), ...sessionControlOperations.values()];
        if (pending.length === 0) return;
        await Promise.all(pending);
      }
    },
    trackedSessionCount: () => bySession.size,
    getTerminalCleanupOperations: () => terminalCleanupOperations,
    stop: async (opts?: { readonly deadlineAtMs?: number }) => {
      stopped = true;
      // The drain can have been left out, or have run out of time before it broke off its runs.
      stopStorageRetries();
      breakOffRuns();
      const deadlineAtMs = opts?.deadlineAtMs ?? Date.now() + TERMINAL_CLEANUP_SHUTDOWN_WAIT_MS;
      stopRunnerAdmission();
      // Subscription shutdown waits for in-flight bus handlers, so it must not outlive the caller's deadline.
      const subscriptionStopped = stopSubscription();
      void ignoreDetachedFailure(subscriptionStopped);
      if (await settlesBefore([subscriptionStopped], deadlineAtMs)) {
        await subscriptionStopped;
      } else {
        logger.warn("agent-runner subscription stop exceeded shutdown wait", { deadlineAtMs });
        void ignoreDetachedFailure(superviseDetachedOperation(subscriptionStopped));
      }
      await stopRunCheckpointWriters(deadlineAtMs);
      if (
        terminalCleanupCompletion &&
        !(await settlesBefore([terminalCleanupCompletion], deadlineAtMs))
      ) {
        logger.warn("terminal agent-runner cleanup exceeded shutdown wait", {
          deadlineAtMs,
          pendingLabels: terminalCleanupOperations.map(({ label }) => label),
        });
      }
      bySession.clear();
      queueLifecycleAttempts.clear();
      reservedQueueEntries.clear();
    },
  };
}

async function publishLifecycle(params: {
  bus: LilacBus;
  headers: {
    request_id: string;
    session_id: string;
    request_client: AdapterPlatform;
    router_session_mode?: "mention" | "active";
  };
  state: RequestLifecycleState;
  detail?: string;
}) {
  const published = await params.bus.publish(
    lilacEventTypes.EvtRequestLifecycleChanged,
    { state: params.state, detail: params.detail, ts: Date.now() },
    { headers: params.headers },
  );
  unwrapOrSignalHostFailure(published);
}

/** A recovered Discord skip keeps the work after its triggering input, not only the skip pair. */
function skippedCheckpointResponseStart(
  checkpoint: readonly ModelMessage[],
  requestClient: string,
): number {
  const start = requestClient === "discord" ? discordResponseStart(checkpoint) : 0;
  return start > 0 ? start : Math.max(0, checkpoint.length - 2);
}

export function selectPersistedTranscriptMessages(input: {
  finalMessages: readonly ModelMessage[];
  responseStartIndex: number;
  isPrimary: boolean;
  didCompact: boolean;
  didRepairHistory?: boolean;
  /** Native history is rebuilt from per-turn rows, so a native row keeps its own input too. */
  native?: { requestId: string; requestMessages: readonly ModelMessage[] };
}): ModelMessage[] {
  if (!input.isPrimary || input.didCompact || (input.native && input.didRepairHistory))
    return [...input.finalMessages];
  if (input.native)
    return selectNativeRunMessages(
      input.finalMessages,
      input.native.requestId,
      input.native.requestMessages,
    );
  return input.finalMessages.slice(input.responseStartIndex);
}

export function resolveCompactionCheckpointMeta(input: {
  isPrimary: boolean;
  isCancelled: boolean;
  shouldSkipSurfaceReply: boolean;
  completedCompactionCount: number;
}) {
  if (
    !input.isPrimary ||
    input.isCancelled ||
    input.shouldSkipSurfaceReply ||
    input.completedCompactionCount <= 0
  ) {
    return undefined;
  }

  return {
    type: "compaction",
    formatVersion: COMPACTION_CHECKPOINT_FORMAT_VERSION,
  } as const;
}
