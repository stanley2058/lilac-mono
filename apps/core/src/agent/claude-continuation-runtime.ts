import {
  hashCanonicalMessagesV1,
  type HistoryProviderState,
  type PrepareModelCall,
} from "@stanley2058/lilac-agent";
import {
  ClaudeAttemptRuntimeOwner,
  ClaudeNativeSessionPreflightError,
  type ClaudeNativeSessionStart,
  type MaterializedClaudeCodeRun,
} from "@stanley2058/lilac-claude-code-bridge";
import type { BridgeLogContext } from "@stanley2058/lilac-surface-contracts/bridge-log";
import type {
  CoreClaudeAttemptMutationError,
  TranscriptSnapshot,
} from "@stanley2058/lilac-transcript/transcript-store";
import { opaqueErrorMessage } from "@stanley2058/lilac-utils";
import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import type { ModelMessage } from "ai";
import { Result, type AnyTaggedError, type Result as ResultType } from "better-result";

export const TEXT_REPLAY_TOOL_INPUT_CHARS = 20_000;
export const TEXT_REPLAY_TOOL_RESULT_CHARS = 40_000;

/** What both Claude continuations take from the run that they serve. */
export type ClaudeContinuationInput = {
  readonly sessionId: string;
  readonly requestId: string;
  readonly providerId: string;
  readonly modelSpecifier: string;
  readonly reasoning: string;
  readonly executionScopeHash: string;
  readonly executionCwd: string;
  readonly materialize: (start: ClaudeNativeSessionStart) => Promise<MaterializedClaudeCodeRun>;
  readonly onDiagnostic?: (event: string, detail: BridgeLogContext, error?: AnyTaggedError) => void;
};

type ClaudeContinuationBinding = {
  readonly claudeSessionId: string;
  readonly canonicalMessageCount: number;
  readonly nativeLastModified: number;
  readonly nativeContextTokens: number;
  readonly revision: number;
};

type ClaudeContinuationAttempt = {
  readonly attemptIndex: number;
  readonly candidateSessionId: string;
  readonly sourceSessionId: string | null;
  readonly state: string;
};

type AttemptOwner = {
  readonly providerId: string;
  readonly lilacSessionId: string;
  readonly requestId: string;
};

type AttemptKey = AttemptOwner & { readonly attemptIndex: number };

type AttemptMutation<TValue> = ResultType<TValue, CoreClaudeAttemptMutationError>;

type ClaudeContinuationStorePort = {
  reserve(
    input: AttemptKey & {
      readonly executionScopeHashVersion: 1;
      readonly executionScopeHash: string;
      readonly candidateSessionId: string;
      readonly sourceSessionId: string | null;
      readonly expectedBindingRevision: number | null;
    },
  ): AttemptMutation<ClaudeContinuationAttempt>;
  recordOutcome(
    input: AttemptKey & { readonly state: "failed" | "cancelled" | "uncertain" },
  ): AttemptMutation<ClaudeContinuationAttempt>;
  getAttempt(input: AttemptKey): ClaudeContinuationAttempt | null;
  promote(input: AttemptKey): AttemptMutation<boolean>;
};

type ClaudeContinuationPublication = AttemptKey & {
  readonly nativeCwd: string;
  readonly nativeLastModified: number;
  readonly nativeContextTokens: number;
  readonly nativeContextMaxTokens: number;
  readonly lastModelSpecifier: string;
  readonly lastReasoning: string;
};

export type ClaudeContinuationTerminal = {
  readonly terminalTranscript: TranscriptSnapshot;
  readonly canonicalMessages: readonly ModelMessage[];
  readonly providerState: HistoryProviderState;
  readonly isCancellationRequested: () => boolean;
};

export type ClaudeContinuationRuntime<
  TTerminal extends ClaudeContinuationTerminal = ClaudeContinuationTerminal,
> = {
  readonly prepareModelCall: PrepareModelCall;
  inputEstimateFloor(input: {
    readonly canonicalMessages: readonly ModelMessage[];
    readonly overlay: readonly ModelMessage[];
    readonly estimateMessagesTokens: (messages: readonly ModelMessage[]) => number;
  }): number | null;
  recordSuccessfulModelCall(canonicalMessages: readonly ModelMessage[]): Promise<void>;
  retireForRetry(): Promise<void>;
  retireForCanonicalReplacement(): Promise<void>;
  finalize(input: TTerminal): Promise<boolean>;
  markTerminalFailure(cancelled: boolean): void;
  markUncertain(): void;
  retireAtRunEnd(): Promise<void>;
  currentRun(): MaterializedClaudeCodeRun | null;
};

type SelectedPayload = { readonly mode: "full" | "suffix"; readonly fresh: boolean };

/** Owns the durable attempts of one run, from the reservation to the promoted binding. */
export function createClaudeContinuationRuntime<
  TBinding extends ClaudeContinuationBinding,
  TTerminal extends ClaudeContinuationTerminal,
>(input: {
  readonly run: ClaudeContinuationInput;
  readonly requestClient: string;
  readonly sourceBinding: TBinding | null;
  readonly bindingHead: string | null;
  readonly store: ClaudeContinuationStorePort;
  readonly select: (canonicalMessages: readonly ModelMessage[]) => {
    readonly binding: TBinding | null;
    readonly reason: string;
  };
  readonly replaysHistory: () => boolean;
  /** Returns the publication of a terminal that the store may bind, or null for any other. */
  readonly verifyTerminal: (
    terminal: TTerminal,
  ) => ((publication: ClaudeContinuationPublication) => ResultType<unknown, AnyTaggedError>) | null;
  /** An attempt whose fingerprint has changed no longer matches the canonical history. */
  readonly fingerprint?: () => string;
}): ClaudeContinuationRuntime<TTerminal> & { takeSelectedPayload(): SelectedPayload | null } {
  const { run, sourceBinding, store } = input;
  const attemptOwner: AttemptOwner = {
    providerId: run.providerId,
    lilacSessionId: run.sessionId,
    requestId: run.requestId,
  };
  let selectedPayload: SelectedPayload | null = null;
  let currentAttempt: ClaudeContinuationAttempt | null = null;
  let currentAttemptFingerprint: string | undefined;

  const diagnostic = (event: string, detail: BridgeLogContext = {}, error?: AnyTaggedError) =>
    run.onDiagnostic?.(
      event,
      {
        requestId: run.requestId,
        sessionId: run.sessionId,
        requestClient: input.requestClient,
        providerId: run.providerId,
        model: run.modelSpecifier,
        reasoning: run.reasoning,
        bindingHead: input.bindingHead,
        bindingRevision: sourceBinding?.revision ?? null,
        ...detail,
      },
      error,
    );

  const recordAttemptOutcome = (state: "failed" | "cancelled" | "uncertain"): void => {
    const attempt = currentAttempt;
    if (!attempt) return;
    const recorded = store.recordOutcome({
      ...attemptOwner,
      attemptIndex: attempt.attemptIndex,
      state,
    });
    if (recorded.isErr()) {
      diagnostic("attempt-outcome-failed", { outcome: state }, recorded.error);
      return;
    }
    diagnostic("attempt-outcome", {
      outcome: state,
      attemptIndex: attempt.attemptIndex,
      candidateSessionId: attempt.candidateSessionId,
      sourceSessionId: attempt.sourceSessionId,
    });
    currentAttempt = null;
  };

  const materializeAttempt = async (attemptIndex: number, binding: TBinding | null) => {
    const candidateSessionId = crypto.randomUUID();
    const reserved = store.reserve({
      ...attemptOwner,
      executionScopeHashVersion: 1,
      executionScopeHash: run.executionScopeHash,
      attemptIndex,
      candidateSessionId,
      sourceSessionId: binding?.claudeSessionId ?? null,
      expectedBindingRevision: sourceBinding?.revision ?? null,
    });
    const attempt = adaptToolResultToHost(reserved);
    currentAttempt = attempt;
    currentAttemptFingerprint = input.fingerprint?.();
    diagnostic("attempt-materialized", {
      mode: binding ? "fork" : "fresh",
      reason: binding ? "exact-binding" : "fresh-selection",
      attemptIndex: attempt.attemptIndex,
      candidateSessionId,
      sourceSessionId: binding?.claudeSessionId ?? null,
    });
    const materialized = await Result.tryPromise({
      try: () =>
        run.materialize(
          binding
            ? {
                mode: "fork",
                baseSessionId: binding.claudeSessionId,
                sessionId: candidateSessionId,
                expectedSourceLastModified: binding.nativeLastModified,
              }
            : { mode: "fresh", sessionId: candidateSessionId },
        ),
      catch: captureError,
    });
    if (materialized.isErr()) {
      recordAttemptOutcome("failed");
      return adaptToolResultToHost(Result.err(materialized.error.cause));
    }
    return {
      run: materialized.value,
      modelSpecifier: run.modelSpecifier,
      initialPayload: binding
        ? ({ mode: "suffix", startIndex: binding.canonicalMessageCount } as const)
        : ({ mode: "full" } as const),
    };
  };

  const owner = new ClaudeAttemptRuntimeOwner<null>({
    factoryInputs: null,
    createCandidate: async ({ attemptIndex, prepareContext }) => {
      const persistedAttemptIndex = attemptIndex * 2;
      const { binding, reason } = input.select(prepareContext.canonicalMessages);
      if (!binding) {
        diagnostic("selection", {
          mode: input.replaysHistory() ? "text-replay" : "fresh",
          reason,
        });
        return await materializeAttempt(persistedAttemptIndex, null);
      }
      diagnostic("selection", { mode: "fork", reason });
      const forked = await Result.tryPromise({
        try: () => materializeAttempt(persistedAttemptIndex, binding),
        catch: captureError,
      });
      if (forked.isErr()) {
        const error = forked.error.cause;
        if (!(error instanceof ClaudeNativeSessionPreflightError)) {
          return adaptToolResultToHost(Result.err(error));
        }
        diagnostic("native-source-invalid", {
          issues: error.issues.map((issue) => issue.code).join(","),
          mode: "fresh",
          reason: "native-source-invalid",
        });
        return await materializeAttempt(persistedAttemptIndex + 1, null);
      }
      return forked.value;
    },
  });

  const cursorMatches = (canonicalMessages: readonly ModelMessage[]): boolean => {
    const cursor = owner.state.cursor;
    return (
      cursor !== null &&
      hashCanonicalMessagesV1(canonicalMessages.slice(0, cursor.canonicalMessageCount)).hash ===
        cursor.canonicalPrefixHash
    );
  };

  return {
    prepareModelCall: async (context) => {
      if (currentAttempt && currentAttemptFingerprint !== input.fingerprint?.()) {
        recordAttemptOutcome("failed");
        await owner.retireForCanonicalReplacement();
      }
      if (currentAttempt && owner.state.cursor && !cursorMatches(context.canonicalMessages)) {
        recordAttemptOutcome("failed");
      }
      const prepared = await owner.prepare(context);
      selectedPayload = {
        mode: prepared.payload.mode,
        fresh: owner.currentCandidate?.run.nativeSession?.getObservation().sourceSessionId === null,
      };
      return prepared;
    },
    takeSelectedPayload: () => {
      const selected = selectedPayload;
      selectedPayload = null;
      return selected;
    },
    inputEstimateFloor: ({ canonicalMessages, overlay, estimateMessagesTokens }) => {
      const cursor = owner.state.cursor;
      const synchronizedCursor =
        cursor !== null &&
        cursor.canonicalMessageCount <= canonicalMessages.length &&
        cursorMatches(canonicalMessages)
          ? cursor
          : null;
      const { binding } = input.select(canonicalMessages);
      const synchronizedMessageCount =
        synchronizedCursor?.canonicalMessageCount ?? binding?.canonicalMessageCount;
      if (synchronizedMessageCount === undefined) return null;
      return owner.getNativeInputEstimateFloor({
        storedNativeContextTokens:
          binding?.canonicalMessageCount === synchronizedMessageCount
            ? binding.nativeContextTokens
            : undefined,
        unsynchronizedSuffixAndOverlayEstimate: estimateMessagesTokens([
          ...canonicalMessages.slice(synchronizedMessageCount),
          ...overlay,
        ]),
      });
    },
    recordSuccessfulModelCall: async (canonicalMessages) => {
      const attempt = await Result.tryPromise({
        try: async () => {
          await owner.recordSuccessfulModelCall(canonicalMessages);
          if (owner.state.phase !== "unusable") return;
          throw new Error(owner.state.unusableReason ?? "Claude native observability failed");
        },
        catch: captureError,
      });
      if (attempt.isErr()) {
        const error = attempt.error.cause;
        recordAttemptOutcome("failed");
        await owner.retireForCanonicalReplacement();
        diagnostic("candidate-observability-lost", {
          mode: "fresh",
          reason: "native-observability-lost",
          error: opaqueErrorMessage(error, "Unknown continuation failure"),
        });
      }
    },
    retireForRetry: async () => {
      recordAttemptOutcome("failed");
      await owner.retireForRetry();
    },
    retireForCanonicalReplacement: async () => {
      recordAttemptOutcome("failed");
      await owner.retireForCanonicalReplacement();
    },
    finalize: async (terminal) => {
      const { canonicalMessages, isCancellationRequested } = terminal;
      const attempt = currentAttempt;
      const candidate = owner.currentCandidate;
      const cursor = owner.state.cursor;
      const publish = input.verifyTerminal(terminal);
      if (
        !attempt ||
        !candidate?.run.nativeSession ||
        !publish ||
        cursor?.canonicalMessageCount !== canonicalMessages.length ||
        !cursorMatches(canonicalMessages)
      ) {
        recordAttemptOutcome("failed");
        return false;
      }
      if (isCancellationRequested()) {
        recordAttemptOutcome("cancelled");
        return false;
      }
      const finalizedResult = await candidate.run.nativeSession.finalizeResult();
      if (finalizedResult.isErr()) {
        recordAttemptOutcome(isCancellationRequested() ? "cancelled" : "failed");
        diagnostic(
          "candidate-finalization-failed",
          { reason: "native-finalization-failed" },
          finalizedResult.error,
        );
        return false;
      }
      const finalized = finalizedResult.value;
      if (!finalized) return false;
      if (isCancellationRequested()) {
        recordAttemptOutcome("cancelled");
        return false;
      }
      const { contextTokens, contextMaxTokens } = finalized.observations;
      if (
        finalized.status !== "promotable" ||
        finalized.candidate === null ||
        contextTokens === null ||
        contextMaxTokens === null
      ) {
        recordAttemptOutcome("failed");
        diagnostic("candidate-unpromotable", {
          reason: "native-finalization-unpromotable",
          issues: finalized.issues.map((issue) => issue.code).join(","),
        });
        return false;
      }
      const { cwd, lastModified } = finalized.candidate;
      const attemptKey: AttemptKey = { ...attemptOwner, attemptIndex: attempt.attemptIndex };
      let publicationRecovered = false;
      const attemptedPublication = Result.try({
        try: () =>
          publish({
            ...attemptKey,
            nativeCwd: cwd,
            nativeLastModified: lastModified,
            nativeContextTokens: contextTokens,
            nativeContextMaxTokens: contextMaxTokens,
            lastModelSpecifier: run.modelSpecifier,
            lastReasoning: run.reasoning,
          }),
        catch: (error) => {
          let message = "Unknown continuation failure";
          if (typeof error === "string") message = error;
          else if (error instanceof Error) message = error.message;
          return { message, captured: error instanceof Error ? undefined : error };
        },
      });
      if (attemptedPublication.isErr()) {
        const persistedState = Result.try({
          try: () => store.getAttempt(attemptKey)?.state ?? null,
          catch: () => null,
        }).match({ ok: (state) => state, err: () => null });
        if (persistedState !== "succeeded") {
          if (persistedState === "active") {
            recordAttemptOutcome(isCancellationRequested() ? "cancelled" : "failed");
          } else {
            currentAttempt = null;
          }
          diagnostic("canonical-publication-failed", {
            mode: "canonical-publication",
            reason: "publication-failed",
            persistedState,
            error: attemptedPublication.error.message,
          });
          return false;
        }
        publicationRecovered = true;
      } else {
        const publication = attemptedPublication.value;
        if (publication.isErr()) {
          recordAttemptOutcome("failed");
          diagnostic(
            "canonical-publication-failed",
            { reason: "transcript-publication-error" },
            publication.error,
          );
          return false;
        }
      }
      diagnostic("canonical-published", {
        mode: "canonical-publication",
        reason: publicationRecovered
          ? "verified-after-publication-error"
          : "verified-terminal-head",
        terminalCanonicalMessageCount: canonicalMessages.length,
      });
      diagnostic("attempt-outcome", {
        outcome: "succeeded",
        attemptIndex: attempt.attemptIndex,
        candidateSessionId: attempt.candidateSessionId,
        sourceSessionId: attempt.sourceSessionId,
      });
      currentAttempt = null;
      const promotion = store.promote(attemptKey);
      if (promotion.isErr()) {
        diagnostic(
          "promotion-failed",
          { mode: "cas", reason: "promotion-failed" },
          promotion.error,
        );
        return false;
      }
      const promoted = promotion.value;
      if (!promoted) {
        diagnostic("promotion-rejected", { mode: "cas", reason: "promotion-rejected", promoted });
        return false;
      }
      diagnostic("promotion", { mode: "cas", reason: "binding-promoted", promoted });
      return true;
    },
    markTerminalFailure: (cancelled) => recordAttemptOutcome(cancelled ? "cancelled" : "failed"),
    markUncertain: () => recordAttemptOutcome("uncertain"),
    retireAtRunEnd: () => owner.retireAtRunEnd(),
    currentRun: () => owner.currentCandidate?.run ?? null,
  };
}
