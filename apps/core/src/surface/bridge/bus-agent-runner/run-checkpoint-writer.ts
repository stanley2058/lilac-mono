import type { ModelMessage } from "ai";
import { Panic, Result, type Result as ResultType } from "better-result";
import type { AgentInputQueueId } from "@stanley2058/lilac-agent";
import type { NativeOutputFrontier } from "@stanley2058/lilac-event-bus";
import type { createLogger } from "@stanley2058/lilac-utils";

import {
  McpImageCheckpointRegistry,
  materializeMcpImageCheckpoint,
} from "@stanley2058/lilac-request-delivery/image-checkpoint";
import { captureError } from "@stanley2058/lilac-utils/error-capture";
import {
  isTemporaryMaterializationFailure,
  type StoredMessageIdentityProjectionV1,
} from "@stanley2058/lilac-transcript/stored-message-materialization";
import {
  AgentRunCheckpointOwnershipRollbackFailed,
  AgentRunCheckpointPreparationFailed,
  persistBlobBackedAgentRunCheckpoint,
} from "@stanley2058/lilac-request-delivery/agent-run-checkpoint-persistence";
import {
  AgentRunJournalConflict,
  AgentRunJournalSqliteFailure,
  type AgentRunCheckpointV1,
  type AgentRunJournalHandle,
  type FinishedReply,
  type RunResponse,
} from "@stanley2058/lilac-request-delivery/agent-run-journal";
import { formatBridgeTaggedErrorForLog } from "@stanley2058/lilac-surface-contracts/bridge-log";
import type { startBusAgentRunner } from "../bus-agent-runner";
import type { RequestDeliveryTerminalOutcome } from "@stanley2058/lilac-request-delivery";
import { projectBusAgentRunnerError } from "./errors";
import { checkpointCorePrimaryLineage } from "./lineage";
import { settlesBefore, type Enqueued, type SessionQueue } from "./session-queue";

type RunCheckpointWriterParams = Pick<
  Parameters<typeof startBusAgentRunner>[0],
  "agentRunJournal" | "blobStore" | "transcriptStore"
>;

/** A checkpoint keeps the user of its turn only, so the message is known when that user sent the request. */
export function restoredTurnMessageRef(
  origin: Enqueued["authenticatedOrigin"],
  checkpoint: Pick<AgentRunCheckpointV1, "currentTurnUserId"> | undefined,
): Enqueued["currentTurnMessageRef"] {
  const userId = checkpoint?.currentTurnUserId;
  return userId === undefined || userId === origin?.userId ? origin?.messageRef : undefined;
}

/** Checkpoints are written in a serialized latest-pending-wins worker. */
export function createRunCheckpointWriter(context: {
  readonly params: RunCheckpointWriterParams;
  readonly logger: ReturnType<typeof createLogger>;
  readonly bySession: ReadonlyMap<string, SessionQueue>;
  readonly reportFatalPanic: (panic: Panic) => void;
}) {
  const { params, logger, bySession, reportFatalPanic } = context;
  const agentRunJournal = params.agentRunJournal ?? null;

  const logJournalFailure = (input: {
    readonly requestDeliveryId: string;
    readonly requestId: string;
    readonly sessionId: string;
    readonly error: Error;
  }): void => {
    logger.warn("agent run journal write failed", {
      requestDeliveryId: input.requestDeliveryId,
      requestId: input.requestId,
      sessionId: input.sessionId,
      errorTag: input.error.name,
    });
  };

  const releaseRunCheckpointBlobs = (input: {
    readonly requestDeliveryId: string;
    readonly requestId: string;
    readonly sessionId: string;
  }): void => {
    const releaseError = params.transcriptStore
      ?.releaseAgentRunCheckpointBlobs?.({ requestDeliveryId: input.requestDeliveryId })
      .match({ ok: () => null, err: (error) => error });
    if (!releaseError) return;
    logger.warn(
      "agent run checkpoint blob reference cleanup deferred",
      formatBridgeTaggedErrorForLog(releaseError, input),
    );
  };

  const resetRunJournal = (input: {
    readonly requestDeliveryId: string;
    readonly requestId: string;
    readonly sessionId: string;
  }): boolean => {
    const journal = agentRunJournal;
    if (!journal) return false;
    const reset = journal.resetRun(input.requestDeliveryId);
    if (reset.isErr()) {
      logJournalFailure({ ...input, error: reset.error });
      return false;
    }
    releaseRunCheckpointBlobs(input);
    return true;
  };

  const openRunJournal = (input: {
    readonly requestDeliveryId: string;
    readonly requestId: string;
    readonly sessionId: string;
  }): AgentRunJournalHandle | null => {
    const journal = agentRunJournal;
    if (!journal) return null;
    const opened = journal.openRun(input);
    if (opened.isErr()) {
      logJournalFailure({ ...input, error: opened.error });
      if (AgentRunJournalSqliteFailure.is(opened.error) || !resetRunJournal(input)) return null;
      return journal.openRun(input).match({
        ok: (handle) => handle,
        err: (error) => {
          logJournalFailure({ ...input, error });
          return null;
        },
      });
    }
    return opened.value;
  };

  const persistRunCheckpoint = async (
    run: NonNullable<SessionQueue["activeRun"]>,
    messages: readonly ModelMessage[],
    canonicalInputIds: readonly AgentInputQueueId[],
    identityProjection: StoredMessageIdentityProjectionV1,
    publishedText: string,
    lastProgressAt: number,
    response: RunResponse,
    nativeOutputFrontier?: NativeOutputFrontier,
    anthropicThinkingRepaired?: boolean,
    finishedReply?: FinishedReply,
  ): Promise<"written" | "unavailable" | "kept-previous"> => {
    const journal = agentRunJournal;
    const requestDeliveryId = run.requestDeliveryId;
    if (!journal || !requestDeliveryId || run.checkpointWriter.disabled) return "unavailable";
    const nextCheckpointedRetainedRequestDeliveryIds = new Set(
      run.checkpointedRetainedRequestDeliveryIds,
    );
    for (const inputId of canonicalInputIds) {
      const retainedRequestDeliveryId = run.retainedRequestDeliveryByInputId.get(inputId);
      if (!retainedRequestDeliveryId) continue;
      nextCheckpointedRetainedRequestDeliveryIds.add(retainedRequestDeliveryId);
    }
    const owner = {
      requestDeliveryId,
      requestId: run.requestId,
      sessionId: run.sessionId,
    };
    const handle = run.journalHandle ?? openRunJournal(owner);
    if (!handle) return "kept-previous";
    const persisted = await persistBlobBackedAgentRunCheckpoint({
      mcpImages: run.mcpImages,
      nativeOutput: nativeOutputFrontier,
      handle,
      journal,
      messages,
      previousCheckpoint: {
        providerMessages: run.checkpointWriter.lastCommittedProviderMessages,
        storedMessages: run.checkpointWriter.lastCommittedStoredMessages,
      },
      retainedPredecessorMessages: run.checkpointWriter.retainedPredecessorStoredMessages,
      identityProjection,
      blobStore: params.blobStore,
      transcriptStore: params.transcriptStore,
      shouldAbandon: () => run.checkpointWriter.abandoned,
      ...(run.corePrimaryLineage
        ? { corePrimaryLineage: checkpointCorePrimaryLineage(run.corePrimaryLineage) }
        : {}),
      loadedCatalogIds: run.toolAuthority.snapshot(),
      anthropicThinkingRepaired,
      finishedReply,
      publishedText,
      lastProgressAt,
      response,
      questionResultIds: run.questionContinuation.checkpoint(messages),
      ...(run.currentTurnUserId ? { currentTurnUserId: run.currentTurnUserId } : {}),
      retainedRequestDeliveries: [...run.retainedRequestDeliveries]
        .filter(([retainedRequestDeliveryId]) =>
          nextCheckpointedRetainedRequestDeliveryIds.has(retainedRequestDeliveryId),
        )
        .map(([retainedRequestDeliveryId, outcome]) => ({
          requestDeliveryId: retainedRequestDeliveryId,
          outcome,
        })),
    });
    if (persisted.isErr()) {
      const checkpointError = persisted.error;
      logger.warn(
        "agent run checkpoint kept previous",
        formatBridgeTaggedErrorForLog(checkpointError, {
          requestDeliveryId,
          requestId: run.requestId,
          sessionId: run.sessionId,
          ...(AgentRunCheckpointPreparationFailed.is(checkpointError)
            ? { stage: checkpointError.stage }
            : {}),
        }),
      );
      const journalError = AgentRunCheckpointOwnershipRollbackFailed.is(checkpointError)
        ? checkpointError.journalError
        : checkpointError;
      if (AgentRunCheckpointOwnershipRollbackFailed.is(checkpointError)) {
        logger.warn(
          "agent run checkpoint blob reference cleanup deferred",
          formatBridgeTaggedErrorForLog(checkpointError.cleanupError, {
            requestDeliveryId,
            requestId: run.requestId,
            sessionId: run.sessionId,
          }),
        );
      }
      if (AgentRunJournalConflict.is(journalError)) {
        run.journalHandle = openRunJournal(owner);
        run.checkpointWriter.disabled = true;
      }
      return "kept-previous";
    }
    const priorCommittedCheckpointMessages = run.checkpointWriter.lastCommittedStoredMessages;
    const checkpoint = persisted.value;
    run.journalHandle = checkpoint.handle;
    if (checkpoint.advanced) {
      run.checkpointWriter.retainedPredecessorStoredMessages = priorCommittedCheckpointMessages;
    }
    run.checkpointWriter.lastCommittedAnthropicThinkingRepaired =
      anthropicThinkingRepaired === true;
    run.checkpointWriter.lastCommittedProviderMessages = messages;
    run.checkpointWriter.lastCommittedStoredMessages = checkpoint.messages;
    for (const inputId of canonicalInputIds) {
      run.retainedRequestDeliveryByInputId.delete(inputId);
    }
    run.checkpointedRetainedRequestDeliveryIds = nextCheckpointedRetainedRequestDeliveryIds;
    if (checkpoint.cleanupError) {
      logger.warn(
        "agent run checkpoint blob reference cleanup deferred",
        formatBridgeTaggedErrorForLog(checkpoint.cleanupError, {
          requestDeliveryId,
          requestId: run.requestId,
          sessionId: run.sessionId,
        }),
      );
    }
    return "written";
  };

  const enqueueRunCheckpoint = (
    run: NonNullable<SessionQueue["activeRun"]>,
    messages: readonly ModelMessage[],
    canonicalInputIds: readonly AgentInputQueueId[],
    identityProjection: StoredMessageIdentityProjectionV1,
    response: RunResponse,
  ): void => {
    if (
      run.checkpointWriter.closed ||
      run.checkpointWriter.disabled ||
      !agentRunJournal ||
      !run.requestDeliveryId
    ) {
      return;
    }
    const { deferredInputIds } = run.checkpointWriter;
    for (const inputId of canonicalInputIds) deferredInputIds.add(inputId);
    // Until the model reads it, a checkpoint would record this input as applied.
    const hasUnreadInput = run.unreadControls.length > 0 || run.unreadJoinedDeliveryIds.size > 0;
    if (hasUnreadInput || run.nativeOutput?.hasPendingText()) return;
    const nativeCheckpoint = run.nativeOutput?.captureCheckpoint();
    const nativeOutputBarrier = nativeCheckpoint?.barrier;
    const pendingInputIds = new Set(run.checkpointWriter.pending?.canonicalInputIds ?? []);
    for (const inputId of deferredInputIds) pendingInputIds.add(inputId);
    deferredInputIds.clear();
    run.checkpointWriter.pending = {
      messages,
      canonicalInputIds: pendingInputIds,
      identityProjection,
      nativeOutputBarrier,
      nativeOutputFrontier: nativeCheckpoint?.frontier,
      anthropicThinkingRepaired: run.anthropicThinkingRepaired,
      finishedReply: messages.at(-1)?.role === "assistant" ? run.finishedReply : undefined,
      publishedText: run.partialText,
      lastProgressAt: run.lastProgressAt,
      acknowledgeNews: run.news.capture(),
      response,
    };
    startRunCheckpointWriter(run);
  };

  function startRunCheckpointWriter(run: NonNullable<SessionQueue["activeRun"]>): void {
    if (run.checkpointWriter.operation || !run.checkpointWriter.pending) return;
    const operation = deferRunCheckpointWriter(run);
    run.checkpointWriter.operation = operation;
  }

  async function deferRunCheckpointWriter(
    run: NonNullable<SessionQueue["activeRun"]>,
  ): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await superviseRunCheckpointWriter(run);
  }

  async function superviseRunCheckpointWriter(
    run: NonNullable<SessionQueue["activeRun"]>,
  ): Promise<void> {
    const completed = await Result.tryPromise({
      try: () => drainRunCheckpointWriter(run),
      catch: captureError,
    });
    const inFlightInputIds = run.checkpointWriter.inFlightInputIds;
    run.checkpointWriter.inFlightInputIds = null;
    run.checkpointWriter.operation = null;
    if (completed.isErr()) {
      for (const inputId of inFlightInputIds ?? []) {
        run.checkpointWriter.retryInputIds.add(inputId);
      }
      if (Panic.is(completed.error.cause)) {
        reportFatalPanic(completed.error.cause);
      } else {
        const error = projectBusAgentRunnerError(
          completed.error.cause,
          "Agent run checkpoint background write failed",
        );
        logger.error("agent run checkpoint background write failed", {
          requestDeliveryId: run.requestDeliveryId,
          requestId: run.requestId,
          sessionId: run.sessionId,
          errorMessage: error.message,
        });
      }
    }
    if (run.checkpointWriter.pending) startRunCheckpointWriter(run);
  }

  async function drainRunCheckpointWriter(
    run: NonNullable<SessionQueue["activeRun"]>,
  ): Promise<void> {
    while (run.checkpointWriter.pending) {
      const pending = run.checkpointWriter.pending;
      run.checkpointWriter.pending = null;
      const canonicalInputIds = new Set(run.checkpointWriter.retryInputIds);
      for (const inputId of pending.canonicalInputIds) canonicalInputIds.add(inputId);
      run.checkpointWriter.inFlightInputIds = canonicalInputIds;
      const outputFailure = pending.nativeOutputBarrier
        ? (await pending.nativeOutputBarrier).match({ ok: () => null, err: (error) => error })
        : null;
      if (outputFailure) {
        for (const inputId of canonicalInputIds) run.checkpointWriter.retryInputIds.add(inputId);
        run.checkpointWriter.inFlightInputIds = null;
        logger.error(
          "native output prevented run checkpoint",
          formatBridgeTaggedErrorForLog(outputFailure, {
            requestId: run.requestId,
            sessionId: run.sessionId,
          }),
        );
        continue;
      }
      const outcome = await persistRunCheckpoint(
        run,
        pending.messages,
        [...canonicalInputIds],
        pending.identityProjection,
        pending.publishedText,
        pending.lastProgressAt,
        pending.response,
        pending.nativeOutputFrontier,
        pending.anthropicThinkingRepaired,
        pending.finishedReply,
      );
      run.checkpointWriter.inFlightInputIds = null;
      if (outcome === "kept-previous") {
        for (const inputId of canonicalInputIds) run.checkpointWriter.retryInputIds.add(inputId);
        continue;
      }
      for (const inputId of canonicalInputIds) run.checkpointWriter.retryInputIds.delete(inputId);
      if (outcome === "written") pending.acknowledgeNews();
    }
  }

  const flushRunCheckpointWriter = async (
    run: NonNullable<SessionQueue["activeRun"]>,
    close = true,
  ): Promise<void> => {
    if (close) run.checkpointWriter.closed = true;
    while (run.checkpointWriter.operation) {
      await run.checkpointWriter.operation;
    }
  };

  const stopRunCheckpointWriters = async (deadlineAtMs: number): Promise<void> => {
    const operations = [...bySession.values()].flatMap((state) => {
      const run = state.activeRun;
      if (!run) return [];
      run.checkpointWriter.closed = true;
      run.checkpointWriter.abandoned = true;
      run.checkpointWriter.pending = null;
      return run.checkpointWriter.operation ? [run.checkpointWriter.operation] : [];
    });
    if (operations.length === 0) return;
    if (await settlesBefore(operations, deadlineAtMs)) return;
    logger.warn("agent run checkpoint writes exceeded shutdown wait", {
      deadlineAtMs,
      pendingCount: operations.length,
    });
  };

  const restorePreviousRunCheckpoint = async (input: {
    readonly entry: Enqueued;
    readonly checkpoint: AgentRunCheckpointV1;
  }): Promise<ResultType<AgentRunJournalHandle | null, AgentRunJournalSqliteFailure>> => {
    const journal = agentRunJournal;
    const requestDeliveryId = input.entry.requestDeliveryId;
    if (!journal || !requestDeliveryId || !journal.promotePreviousCheckpoint)
      return Result.ok(null);
    const owner = {
      requestDeliveryId,
      requestId: input.entry.requestId,
      sessionId: input.entry.sessionId,
    };
    const currentHandle = input.entry.journalHandle;
    if (!currentHandle) return Result.ok(null);
    const promoted = journal.promotePreviousCheckpoint(currentHandle, input.checkpoint);
    if (promoted.isErr()) {
      logger.warn(
        "agent run previous checkpoint restore failed",
        formatBridgeTaggedErrorForLog(promoted.error, owner),
      );
      return AgentRunJournalSqliteFailure.is(promoted.error)
        ? Result.err(promoted.error)
        : Result.ok(null);
    }
    const cleanupError = params.transcriptStore?.replaceAgentRunCheckpointBlobs
      ?.call(params.transcriptStore, {
        requestDeliveryId,
        messages: input.checkpoint.messages,
      })
      .match({ ok: () => undefined, err: (error) => error });
    if (cleanupError) {
      logger.warn(
        "agent run checkpoint blob reference cleanup deferred",
        formatBridgeTaggedErrorForLog(cleanupError, owner),
      );
    }
    return Result.ok(promoted.value);
  };

  const materializePreviousRunCheckpoint = async (input: {
    readonly imageRegistry: McpImageCheckpointRegistry;
    readonly entry: Enqueued;
    readonly identityProjection: StoredMessageIdentityProjectionV1;
  }): Promise<
    | {
        readonly kind: "restored";
        readonly checkpoint: AgentRunCheckpointV1;
        readonly messages: ModelMessage[];
        readonly handle: AgentRunJournalHandle;
      }
    | { readonly kind: "unavailable" }
    /** Another attempt can still restore it. */
    | { readonly kind: "unread"; readonly error: Error }
  > => {
    const checkpoint = input.entry.previousRecoveryCheckpoint;
    if (!checkpoint) return { kind: "unavailable" };
    const materialized = await materializeMcpImageCheckpoint({
      imageRegistry: input.imageRegistry,
      mcpImages: checkpoint.mcpImages,
      messages: checkpoint.messages,
      blobStore: params.blobStore,
      identityProjection: input.identityProjection,
    });
    if (materialized.isErr()) {
      logger.warn(
        "agent run previous checkpoint blob unavailable",
        formatBridgeTaggedErrorForLog(materialized.error, {
          requestDeliveryId: input.entry.requestDeliveryId,
          requestId: input.entry.requestId,
          sessionId: input.entry.sessionId,
        }),
      );
      return isTemporaryMaterializationFailure(materialized.error)
        ? { kind: "unread", error: materialized.error }
        : { kind: "unavailable" };
    }
    const restored = await restorePreviousRunCheckpoint({ entry: input.entry, checkpoint });
    if (restored.isErr()) return { kind: "unread", error: restored.error };
    const handle = restored.value;
    return handle
      ? { kind: "restored", checkpoint, messages: materialized.value, handle }
      : { kind: "unavailable" };
  };

  const installPreviousRunCheckpoint = (input: {
    readonly entry: Enqueued;
    readonly recovery: NonNullable<Enqueued["recovery"]>;
    readonly checkpoint: AgentRunCheckpointV1;
    readonly messages: ModelMessage[];
    readonly handle: AgentRunJournalHandle;
  }): void => {
    logger.warn("agent run checkpoint restore used previous checkpoint", {
      requestDeliveryId: input.entry.requestDeliveryId,
      requestId: input.entry.requestId,
      sessionId: input.entry.sessionId,
    });
    input.entry.lastProgressAt =
      input.checkpoint.lastProgressAt ?? input.entry.previousRecoveryCheckpointAt;
    input.recovery.checkpointMessages = input.messages;
    input.recovery.nativeOutputFrontier = input.checkpoint.nativeOutput;
    input.recovery.anthropicThinkingRepaired = input.checkpoint.anthropicThinkingRepaired;
    input.recovery.finishedReply = input.checkpoint.finishedReply;
    input.recovery.partialText = input.checkpoint.publishedText;
    input.recovery.response = input.checkpoint.response;
    input.entry.questionResultIds = input.checkpoint.questionResultIds;
    input.entry.storedRecoveryCheckpoint = [...input.checkpoint.messages];
    input.entry.recoveryMcpImages = input.checkpoint.mcpImages;
    input.entry.retainedRequestDeliveries = input.checkpoint.retainedRequestDeliveries;
    input.entry.journalHandle = input.handle;
    input.entry.corePrimaryLineage =
      input.checkpoint.corePrimaryLineage ?? input.entry.acceptedCorePrimaryLineage;
    if (input.checkpoint.loadedCatalogIds) {
      input.entry.loadedCatalogIds = [...input.checkpoint.loadedCatalogIds];
    } else {
      delete input.entry.loadedCatalogIds;
    }
    input.entry.currentTurnUserId =
      input.checkpoint.currentTurnUserId ?? input.entry.acceptedCurrentTurnUserId;
    input.entry.currentTurnMessageRef = restoredTurnMessageRef(
      input.entry.authenticatedOrigin,
      input.checkpoint,
    );
    delete input.entry.previousRecoveryCheckpoint;
    delete input.entry.previousRecoveryCheckpointAt;
  };

  const fallBackRunCheckpointToAcceptedWork = (input: {
    readonly entry: Enqueued;
    readonly error: Error;
  }): void => {
    logger.warn(
      "agent run checkpoint restore fell back to accepted work",
      formatBridgeTaggedErrorForLog(input.error, {
        requestDeliveryId: input.entry.requestDeliveryId,
        requestId: input.entry.requestId,
        sessionId: input.entry.sessionId,
      }),
    );
    if (input.entry.requestDeliveryId) {
      resetRunJournal({
        requestDeliveryId: input.entry.requestDeliveryId,
        requestId: input.entry.requestId,
        sessionId: input.entry.sessionId,
      });
    }
    delete input.entry.recovery;
    delete input.entry.lastProgressAt;
    delete input.entry.storedRecoveryCheckpoint;
    delete input.entry.recoveryMcpImages;
    delete input.entry.previousRecoveryCheckpoint;
    delete input.entry.previousRecoveryCheckpointAt;
    delete input.entry.retainedRequestDeliveries;
    delete input.entry.journalHandle;
    delete input.entry.loadedCatalogIds;
    input.entry.corePrimaryLineage = input.entry.acceptedCorePrimaryLineage;
    input.entry.currentTurnUserId = input.entry.acceptedCurrentTurnUserId;
    input.entry.currentTurnMessageRef = input.entry.authenticatedOrigin?.messageRef;
  };

  const markRunTerminal = (
    run: NonNullable<SessionQueue["activeRun"]>,
    outcome: RequestDeliveryTerminalOutcome,
    finalReplayDeadline: number | undefined,
  ): void => {
    const journal = agentRunJournal;
    const requestDeliveryId = run.requestDeliveryId;
    if (!journal || !requestDeliveryId) return;
    const owner = {
      requestDeliveryId,
      requestId: run.requestId,
      sessionId: run.sessionId,
    };
    const handle = run.journalHandle ?? openRunJournal(owner);
    if (!handle) return;
    const terminal = journal.markTerminal(handle, {
      outcome,
      ...(finalReplayDeadline === undefined ? {} : { finalReplayDeadline }),
    });
    terminal.match({
      ok: (nextHandle) => {
        run.journalHandle = nextHandle;
      },
      err: (error) => {
        logJournalFailure({ ...owner, error });
        if (AgentRunJournalSqliteFailure.is(error)) return;
        resetRunJournal(owner);
        run.journalHandle = null;
      },
    });
  };

  return {
    journal: () => agentRunJournal,
    releaseRunCheckpointBlobs,
    openRunJournal,
    enqueueRunCheckpoint,
    flushRunCheckpointWriter,
    stopRunCheckpointWriters,
    materializePreviousRunCheckpoint,
    installPreviousRunCheckpoint,
    fallBackRunCheckpointToAcceptedWork,
    markRunTerminal,
  };
}
