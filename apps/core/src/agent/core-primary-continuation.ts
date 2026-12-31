import type { RunCorePrimaryLineage } from "@stanley2058/lilac-event-bus/run-primary-lineage";
import { isDeepStrictEqual } from "node:util";

import type { ModelMessage } from "ai";
import {
  isGeneratedMessage,
  prepareContextHandoff,
  type HistoryProviderState,
} from "@stanley2058/lilac-agent";
import type { CorePrimaryLineageV2, StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { Result, type Result as ResultType } from "better-result";

import {
  computeCorePrimaryClaudeTerminalHead,
  type CoreClaudeAttemptMutationError,
  type CorePrimaryClaudeSessionBinding,
  type TranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";
import {
  projectStoredMessagesV1,
  type StoredMessageProjectionError,
} from "@stanley2058/lilac-transcript/stored-message-materialization";
import {
  createClaudeContinuationRuntime,
  type ClaudeContinuationInput,
  type ClaudeContinuationRuntime,
  type ClaudeContinuationTerminal,
} from "./claude-continuation-runtime";

type CorePrimaryContinuationStore = Required<
  Pick<
    TranscriptStore,
    | "getCorePrimaryClaudeSessionBinding"
    | "getCorePrimaryLineageManifest"
    | "getRequestTranscript"
    | "getCorePrimaryClaudeSessionAttempt"
    | "reserveCorePrimaryClaudeSessionAttempt"
    | "recordCorePrimaryClaudeSessionAttemptOutcome"
    | "publishCorePrimaryClaudeSuccess"
    | "promoteCorePrimaryClaudeSessionBinding"
  >
>;

export type CorePrimaryPrefixSelection =
  | { readonly mode: "fork"; readonly canonicalEnd: number }
  | {
      readonly mode: "fresh";
      readonly reason:
        | "fresh-only"
        | "missing-binding"
        | "lineage-version-mismatch"
        | "atom-count-unreachable"
        | "prefix-digest-mismatch"
        | "canonical-count-mismatch"
        | "pre-input-head-mismatch"
        | "scope-mismatch"
        | "native-cwd-mismatch"
        | "canonical-alignment-mismatch";
    };

export type CorePrimaryClaudeRuntime = ClaudeContinuationRuntime & {
  prepareFullBudgetView(
    canonicalMessages: readonly ModelMessage[],
    canonicalStartIndex?: number,
  ): ModelMessage[];
  prepareHistoryView(canonicalMessages: readonly ModelMessage[]): ModelMessage[];
};

export function supportsCorePrimaryContinuationStore(
  store: TranscriptStore,
): store is TranscriptStore & CorePrimaryContinuationStore {
  return (
    typeof store.getCorePrimaryClaudeSessionBinding === "function" &&
    typeof store.getCorePrimaryLineageManifest === "function" &&
    typeof store.getRequestTranscript === "function" &&
    typeof store.getCorePrimaryClaudeSessionAttempt === "function" &&
    typeof store.reserveCorePrimaryClaudeSessionAttempt === "function" &&
    typeof store.recordCorePrimaryClaudeSessionAttemptOutcome === "function" &&
    typeof store.publishCorePrimaryClaudeSuccess === "function" &&
    typeof store.promoteCorePrimaryClaudeSessionBinding === "function"
  );
}

export function selectCorePrimaryClaudePrefix(input: {
  readonly lineage: CorePrimaryLineageV2 | undefined;
  readonly canonicalMessages: readonly ModelMessage[];
  readonly canonicalStoredMessages?: readonly StoredMessageV1[];
  readonly binding: CorePrimaryClaudeSessionBinding | null;
  readonly executionScopeHash: string;
  readonly executionCwd: string;
}): CorePrimaryPrefixSelection {
  if (input.lineage?.state !== "complete") return { mode: "fresh", reason: "fresh-only" };
  const latestRequest = input.lineage.segments
    .flatMap((segment) => segment.atoms)
    .findLast((atom) => atom.kind === "request");
  if (latestRequest?.kind === "request" && latestRequest.providerFamily !== "claude-code")
    return { mode: "fresh", reason: "fresh-only" };
  const binding = input.binding;
  if (!binding) return { mode: "fresh", reason: "missing-binding" };
  if (binding.lineageVersion !== input.lineage.lineageVersion) {
    return { mode: "fresh", reason: "lineage-version-mismatch" };
  }
  const segment = input.lineage.segments.find(
    (candidate) => candidate.cumulativeAtomCount === binding.atomCount,
  );
  if (!segment) return { mode: "fresh", reason: "atom-count-unreachable" };
  if (segment.cumulativePrefixDigest !== binding.prefixDigest) {
    return { mode: "fresh", reason: "prefix-digest-mismatch" };
  }
  if (segment.canonicalEnd !== binding.canonicalMessageCount) {
    return { mode: "fresh", reason: "canonical-count-mismatch" };
  }
  if (segment.canonicalEnd !== input.lineage.currentCanonicalStart) {
    return { mode: "fresh", reason: "pre-input-head-mismatch" };
  }
  if (
    binding.executionScopeHashVersion !== 1 ||
    binding.executionScopeHash !== input.executionScopeHash
  ) {
    return { mode: "fresh", reason: "scope-mismatch" };
  }
  if (binding.nativeCwd !== input.executionCwd) {
    return { mode: "fresh", reason: "native-cwd-mismatch" };
  }
  if (
    !isDeepStrictEqual(
      input.lineage.segments.flatMap((candidate) => candidate.canonicalMessages),
      input.canonicalStoredMessages ?? input.canonicalMessages,
    )
  ) {
    return { mode: "fresh", reason: "canonical-alignment-mismatch" };
  }
  return { mode: "fork", canonicalEnd: segment.canonicalEnd };
}

type HistoryFamily = "claude-code" | "ai-sdk";

/** Only Claude Code executes its tools itself, and neither family accepts the tool calls of the other. */
function hasForeignToolCalls(
  messages: readonly {
    readonly role: string;
    readonly content:
      | string
      | readonly { readonly type: string; readonly providerExecuted?: boolean }[];
  }[],
  targetFamily: HistoryFamily,
): boolean {
  return messages.some(
    (message) =>
      message.role === "assistant" &&
      typeof message.content !== "string" &&
      message.content.some(
        (part) =>
          part.type === "tool-call" &&
          Boolean(part.providerExecuted) !== (targetFamily === "claude-code"),
      ),
  );
}

/** Whether the history comes from the other family. A lineage that Core could not verify does not say so. */
export function shouldReplayCorePrimaryHistory(input: {
  readonly lineage: RunCorePrimaryLineage | undefined;
  readonly canonicalMessages: readonly ModelMessage[];
  readonly canonicalStartIndex?: number;
  readonly historicalEnd: number;
  readonly store: Pick<TranscriptStore, "getRequestTranscript">;
  readonly targetFamily: HistoryFamily;
}): boolean {
  const { lineage, targetFamily } = input;
  if (input.historicalEnd <= 0) return false;
  if (!lineage) return true;
  if (lineage.state === "fresh-only") {
    if (lineage.verifiedHistory)
      return !lineage.verifiedHistory.compatibleFamilies.includes(targetFamily);
    return hasForeignToolCalls(
      input.canonicalMessages.slice(
        0,
        Math.max(0, input.historicalEnd - (input.canonicalStartIndex ?? 0)),
      ),
      targetFamily,
    );
  }
  const storedFamilyOf = (atom: (typeof lineage.segments)[number]["atoms"][number] | undefined) => {
    if (atom?.kind === "request") return atom.providerFamily;
    if (atom?.kind !== "checkpoint") return undefined;
    const { requestId } = atom;
    return input.store.getRequestTranscript?.({ requestId }).unwrapOr(null)?.providerState
      ?.lastFamily;
  };
  return lineage.segments
    .filter((segment) => segment.canonicalStart < input.historicalEnd)
    .some((segment) => {
      const storedFamily = storedFamilyOf(segment.atoms[0]);
      if (storedFamily !== undefined && storedFamily !== targetFamily) return true;
      return hasForeignToolCalls(segment.canonicalMessages, targetFamily);
    });
}

/** The end of what the model has answered. A handoff shortens nothing behind it. */
function answeredEnd(messages: readonly ModelMessage[], end: number): number {
  return messages.slice(0, end).findLastIndex((message) => message.role !== "user") + 1;
}

export function prepareCorePrimaryHistoryView(input: {
  readonly canonicalMessages: readonly ModelMessage[];
  readonly lineage: CorePrimaryLineageV2 | undefined;
  readonly replayHistoricalPrefix: boolean;
  readonly sourceProviderState?: HistoryProviderState;
  readonly targetFamily: HistoryFamily;
  readonly canonicalStartIndex?: number;
}): ModelMessage[] {
  if (!input.lineage) {
    const currentStart = Math.max(
      0,
      input.canonicalMessages.findLastIndex(
        (message) => message.role === "user" && !isGeneratedMessage(message),
      ),
    );
    const historyEnd = answeredEnd(input.canonicalMessages, currentStart);
    const history = input.canonicalMessages.slice(0, historyEnd);
    const foreignTools = hasForeignToolCalls(history, input.targetFamily);
    const crossed =
      input.sourceProviderState !== undefined &&
      input.sourceProviderState.lastFamily !== input.targetFamily;
    if (!foreignTools && !crossed) return [...input.canonicalMessages];
    return [...prepareContextHandoff(history), ...input.canonicalMessages.slice(historyEnd)];
  }
  if (!input.replayHistoricalPrefix) return [...input.canonicalMessages];
  const requestedHistoricalEnd = answeredEnd(
    input.canonicalMessages,
    Math.max(0, input.lineage.currentCanonicalStart - (input.canonicalStartIndex ?? 0)),
  );
  const structuralToolExchangeStart =
    requestedHistoricalEnd === input.canonicalMessages.length ||
    input.canonicalMessages[requestedHistoricalEnd]?.role === "tool"
      ? completedToolExchangeStart(input.canonicalMessages, requestedHistoricalEnd)
      : null;
  // A continuation-triggering tool result must remain structural even if a stale
  // lineage boundary classifies the whole transcript as portable history.
  const historicalEnd = structuralToolExchangeStart ?? requestedHistoricalEnd;
  return [
    ...prepareContextHandoff(input.canonicalMessages.slice(0, historicalEnd)),
    ...input.canonicalMessages.slice(historicalEnd),
  ];
}

function completedToolExchangeStart(messages: readonly ModelMessage[], end: number): number | null {
  if (end <= 0) return null;

  let firstToolIndex = messages[end]?.role === "tool" ? end : end - 1;
  if (messages[firstToolIndex]?.role !== "tool") return null;
  while (firstToolIndex > 0 && messages[firstToolIndex - 1]?.role === "tool") {
    firstToolIndex -= 1;
  }

  let toolEnd = firstToolIndex;
  while (toolEnd < messages.length && messages[toolEnd]?.role === "tool") {
    toolEnd += 1;
  }

  const assistantIndex = firstToolIndex - 1;
  const assistant = messages[assistantIndex];
  if (assistant?.role !== "assistant" || !Array.isArray(assistant.content)) return null;

  const unresolved = new Set<string>();
  for (const part of assistant.content) {
    if (part.type === "tool-call") {
      if (unresolved.has(part.toolCallId)) return null;
      unresolved.add(part.toolCallId);
    } else if (part.type === "tool-result" && !unresolved.delete(part.toolCallId)) {
      return null;
    }
  }
  if (unresolved.size === 0) return null;

  for (let index = firstToolIndex; index < toolEnd; index += 1) {
    const message = messages[index];
    if (message?.role !== "tool") return null;
    for (const part of message.content) {
      if (part.type !== "tool-result" || !unresolved.delete(part.toolCallId)) return null;
    }
  }

  return unresolved.size === 0 ? assistantIndex : null;
}

function lineageFingerprint(lineage: CorePrimaryLineageV2 | undefined): string {
  if (!lineage) return "missing";
  if (lineage.state === "fresh-only") {
    return `fresh-only:${lineage.reason}:${lineage.currentCanonicalStart}`;
  }
  const last = lineage.segments[lineage.segments.length - 1];
  return last
    ? `complete:${lineage.currentCanonicalStart}:${last.cumulativeAtomCount}:${last.cumulativePrefixDigest}:${last.canonicalEnd}`
    : "complete:empty";
}

export function createCorePrimaryClaudeRuntime(
  input: ClaudeContinuationInput & {
    readonly store: CorePrimaryContinuationStore;
    readonly getLineage: () => RunCorePrimaryLineage | undefined;
    readonly projectCanonicalStoredMessages?: (
      messages: readonly ModelMessage[],
    ) => ResultType<StoredMessageV1[], StoredMessageProjectionError>;
  },
): ResultType<CorePrimaryClaudeRuntime, CoreClaudeAttemptMutationError> {
  const { store } = input;
  const requestClient = "discord";
  const sourceBindingResult = store.getCorePrimaryClaudeSessionBinding({
    providerId: input.providerId,
    requestClient,
    lilacSessionId: input.sessionId,
  });
  if (sourceBindingResult.isErr()) return Result.err(sourceBindingResult.error);
  const sourceBinding = sourceBindingResult.value;
  const projectCanonicalStoredMessages =
    input.projectCanonicalStoredMessages ?? projectStoredMessagesV1;
  const replaysHistory = (
    canonicalMessages: readonly ModelMessage[],
    canonicalStartIndex = 0,
  ): boolean => {
    const lineage = input.getLineage();
    return shouldReplayCorePrimaryHistory({
      lineage,
      canonicalMessages,
      canonicalStartIndex,
      historicalEnd: lineage?.currentCanonicalStart ?? 0,
      store,
      targetFamily: "claude-code",
    });
  };

  const { takeSelectedPayload, ...runtime } = createClaudeContinuationRuntime<
    CorePrimaryClaudeSessionBinding,
    ClaudeContinuationTerminal
  >({
    run: input,
    requestClient,
    sourceBinding,
    bindingHead: sourceBinding?.prefixDigest ?? null,
    store: {
      reserve: (attempt) =>
        store.reserveCorePrimaryClaudeSessionAttempt({ ...attempt, requestClient }),
      recordOutcome: (outcome) =>
        store.recordCorePrimaryClaudeSessionAttemptOutcome({ ...outcome, requestClient }),
      getAttempt: (attempt) =>
        store.getCorePrimaryClaudeSessionAttempt({ ...attempt, requestClient }),
      promote: (attempt) =>
        store.promoteCorePrimaryClaudeSessionBinding({ ...attempt, requestClient }),
    },
    select: (canonicalMessages) => {
      const selection = selectCorePrimaryClaudePrefix({
        lineage: input.getLineage(),
        canonicalMessages,
        canonicalStoredMessages:
          projectCanonicalStoredMessages(canonicalMessages).unwrapOr(undefined),
        binding: sourceBinding,
        executionScopeHash: input.executionScopeHash,
        executionCwd: input.executionCwd,
      });
      return selection.mode === "fork"
        ? { binding: sourceBinding, reason: "exact-binding" }
        : { binding: null, reason: selection.reason };
    },
    replaysHistory,
    fingerprint: () => lineageFingerprint(input.getLineage()),
    verifyTerminal: ({ terminalTranscript, canonicalMessages, providerState }) => {
      const manifest = store
        .getCorePrimaryLineageManifest({ requestId: terminalTranscript.requestId })
        .unwrapOr(null);
      if (
        !manifest ||
        terminalTranscript.messages.length === 0 ||
        terminalTranscript.transcriptDigest === undefined
      ) {
        return null;
      }
      const expectedCanonicalMessages = [
        ...manifest.segments.flatMap((segment) => segment.canonicalMessages),
        ...terminalTranscript.messages,
      ];
      const storedCanonicalMessages =
        projectCanonicalStoredMessages(canonicalMessages).unwrapOr(null);
      if (
        storedCanonicalMessages === null ||
        !isDeepStrictEqual(expectedCanonicalMessages, storedCanonicalMessages)
      ) {
        return null;
      }
      const terminalHead = computeCorePrimaryClaudeTerminalHead({
        manifest,
        requestId: terminalTranscript.requestId,
        transcriptDigest: terminalTranscript.transcriptDigest,
        responseMessageCount: terminalTranscript.messages.length,
        providerState,
      }).unwrapOr(null);
      if (terminalHead?.canonicalMessageCount !== canonicalMessages.length) return null;
      return (publication) =>
        store.publishCorePrimaryClaudeSuccess({
          ...publication,
          requestClient,
          terminalRequestId: terminalTranscript.requestId,
          terminalLineageVersion: terminalHead.lineageVersion,
          terminalAtomCount: terminalHead.atomCount,
          terminalPrefixDigest: terminalHead.prefixDigest,
          terminalCanonicalMessageCount: terminalHead.canonicalMessageCount,
          providerState,
        });
    },
  });

  return Result.ok({
    ...runtime,
    prepareFullBudgetView: (canonicalMessages, canonicalStartIndex = 0) =>
      prepareCorePrimaryHistoryView({
        canonicalMessages,
        lineage: input.getLineage(),
        replayHistoricalPrefix: replaysHistory(canonicalMessages, canonicalStartIndex),
        targetFamily: "claude-code",
        canonicalStartIndex,
      }),
    prepareHistoryView: (canonicalMessages) => {
      const selected = takeSelectedPayload();
      return prepareCorePrimaryHistoryView({
        canonicalMessages,
        lineage: input.getLineage(),
        replayHistoricalPrefix:
          selected?.mode === "full" && selected.fresh && replaysHistory(canonicalMessages),
        targetFamily: "claude-code",
      });
    },
  });
}
