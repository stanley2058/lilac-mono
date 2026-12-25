import { createHash } from "node:crypto";

import { modelMessageSchema, type ModelMessage } from "ai";
import {
  canonicalJsonStringify,
  hashCanonicalMessagesV1,
  hashExecutionScopeV1,
  prepareContextHandoff,
} from "@stanley2058/lilac-agent";
import { Result, type Result as ResultType } from "better-result";
import { type SubagentExecution } from "@stanley2058/lilac-utils";

import {
  type CoreClaudeAttemptMutationError,
  type CoreNamedClaudeSessionBinding,
  type TranscriptSnapshot,
  type TranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";
import { hashCanonicalStoredMessagesV2 } from "@stanley2058/lilac-transcript/transcript-persistence-codec";
import { projectStoredMessagesV1 } from "@stanley2058/lilac-transcript/stored-message-materialization";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import {
  createClaudeContinuationRuntime,
  TEXT_REPLAY_TOOL_INPUT_CHARS,
  TEXT_REPLAY_TOOL_RESULT_CHARS,
  type ClaudeContinuationInput,
  type ClaudeContinuationRuntime,
  type ClaudeContinuationTerminal,
} from "./claude-continuation-runtime";

function decodeStoredContinuationModelMessages(
  messages: readonly StoredMessageV1[],
): ModelMessage[] | null {
  const decoded = modelMessageSchema.array().safeParse(messages);
  return decoded.success ? decoded.data : null;
}

type CoreNamedContinuationStore = Required<
  Pick<
    TranscriptStore,
    | "getCoreNamedClaudeSessionBinding"
    | "getLatestCompleteNamedTranscript"
    | "getRequestTranscript"
    | "getCoreNamedClaudeSessionAttempt"
    | "reserveCoreNamedClaudeSessionAttempt"
    | "recordCoreNamedClaudeSessionAttemptOutcome"
    | "publishCoreNamedClaudeSuccess"
    | "promoteCoreNamedClaudeSessionBinding"
  >
>;

type CoreNamedClaudeTerminal = ClaudeContinuationTerminal & {
  readonly storedCanonicalMessages?: readonly StoredMessageV1[];
};

export type CoreNamedClaudeRuntime = ClaudeContinuationRuntime<CoreNamedClaudeTerminal> & {
  prepareHistoryView(canonicalMessages: readonly ModelMessage[]): ModelMessage[];
};

export function supportsCoreNamedContinuationStore(
  store: TranscriptStore,
): store is TranscriptStore & CoreNamedContinuationStore {
  return (
    typeof store.getCoreNamedClaudeSessionBinding === "function" &&
    typeof store.getLatestCompleteNamedTranscript === "function" &&
    typeof store.getRequestTranscript === "function" &&
    typeof store.getCoreNamedClaudeSessionAttempt === "function" &&
    typeof store.reserveCoreNamedClaudeSessionAttempt === "function" &&
    typeof store.recordCoreNamedClaudeSessionAttemptOutcome === "function" &&
    typeof store.publishCoreNamedClaudeSuccess === "function" &&
    typeof store.promoteCoreNamedClaudeSessionBinding === "function"
  );
}

export function shouldReplayCoreNamedHistory(input: {
  readonly sourceTranscript: TranscriptSnapshot | null;
  readonly targetFamily: "claude-code" | "ai-sdk";
}): boolean {
  const source = input.sourceTranscript;
  return (
    source !== null &&
    source.messages.length > 0 &&
    (source.providerState == null ||
      source.providerState.containsCrossFamilyTurns ||
      source.providerState.lastFamily !== input.targetFamily)
  );
}

export function prepareCoreNamedHistoryView(input: {
  readonly canonicalMessages: readonly ModelMessage[];
  readonly sourceMessages: readonly ModelMessage[];
  readonly currentTurnMessages: readonly ModelMessage[];
  readonly replayHistoricalPrefix: boolean;
  readonly targetFamily: "claude-code" | "ai-sdk";
  readonly modelSpecifier: string;
}): ModelMessage[] {
  if (!input.replayHistoricalPrefix || input.sourceMessages.length === 0) {
    return [...input.canonicalMessages];
  }
  const sourceHash = hashCanonicalMessagesV1(input.sourceMessages).hash;
  const exactSourcePrefix =
    input.sourceMessages.length <= input.canonicalMessages.length &&
    hashCanonicalMessagesV1(input.canonicalMessages.slice(0, input.sourceMessages.length)).hash ===
      sourceHash;
  let historicalMessageCount: number;
  if (exactSourcePrefix) {
    historicalMessageCount = input.sourceMessages.length;
  } else if (input.currentTurnMessages.length > 0) {
    const currentTurnHash = hashCanonicalMessagesV1(input.currentTurnMessages).hash;
    historicalMessageCount = input.canonicalMessages.length;
    for (
      let index = input.canonicalMessages.length - input.currentTurnMessages.length;
      index >= 0;
      index -= 1
    ) {
      if (
        hashCanonicalMessagesV1(
          input.canonicalMessages.slice(index, index + input.currentTurnMessages.length),
        ).hash === currentTurnHash
      ) {
        historicalMessageCount = index;
        break;
      }
    }
  } else {
    historicalMessageCount = input.canonicalMessages.length;
  }
  return [
    ...prepareContextHandoff(input.canonicalMessages.slice(0, historicalMessageCount), {
      providerFamily: input.targetFamily,
      modelSpecifier: input.modelSpecifier,
      maxToolInputChars: TEXT_REPLAY_TOOL_INPUT_CHARS,
      maxToolResultChars: TEXT_REPLAY_TOOL_RESULT_CHARS,
    }),
    ...input.canonicalMessages.slice(historicalMessageCount),
  ];
}

function semanticFingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
}

function normalizeDirectToolAuthorityName(name: string): string {
  return name === "patch" || name === "edit" ? "workspace_edit" : name;
}

export function coreProfileExecutionScopeAuthority(
  execution: SubagentExecution,
): boolean | SubagentExecution {
  return execution === "native" ? true : execution;
}

export function hashCoreNamedExecutionScope(input: {
  readonly canonicalCwd: string;
  readonly providerIdentity: string;
  readonly nativeStorageNamespaceIdentity: string;
  readonly nativeExecutableConfig: unknown;
  readonly profile: string;
  readonly safetyMode: string;
  readonly profileAuthority: unknown;
  readonly pluginAuthority: unknown;
  readonly workflowAuthority: unknown;
  readonly systemPolicy: unknown;
  readonly directToolNames: readonly string[];
  readonly externalToolAuthority: readonly unknown[];
  readonly subagentAuthority: {
    readonly enabled: boolean;
    readonly maxDepth: number;
    readonly currentDepth: number;
  };
}) {
  const directTools = [
    ...new Set(input.directToolNames.map(normalizeDirectToolAuthorityName)),
  ].sort();
  const effectiveSubagentAuthority = {
    ...input.subagentAuthority,
    available:
      input.subagentAuthority.enabled &&
      input.subagentAuthority.currentDepth < input.subagentAuthority.maxDepth &&
      input.safetyMode !== "restricted" &&
      directTools.includes("subagent_delegate"),
  };
  return hashExecutionScopeV1({
    canonicalCwd: input.canonicalCwd,
    providerIdentity: input.providerIdentity,
    nativeStorageNamespaceIdentity: input.nativeStorageNamespaceIdentity,
    nativeExecutableConfigIdentity: semanticFingerprint(input.nativeExecutableConfig),
    profile: input.profile,
    safetyMode: input.safetyMode,
    effectiveAuthorityFingerprint: semanticFingerprint({
      profile: input.profileAuthority,
      plugins: input.pluginAuthority,
      workflow: input.workflowAuthority,
      subagents: effectiveSubagentAuthority,
    }),
    systemPolicyFingerprint: semanticFingerprint(input.systemPolicy),
    effectiveToolMcpAuthorityFingerprint: semanticFingerprint({
      directTools,
      externalTools: input.externalToolAuthority,
      subagents: effectiveSubagentAuthority,
    }),
  });
}

export function createCoreNamedClaudeRuntime(
  input: ClaudeContinuationInput & {
    readonly store: CoreNamedContinuationStore;
    readonly requestClient: TranscriptSnapshot["requestClient"];
    readonly sourceTranscript: TranscriptSnapshot | null;
    readonly sourceMessages?: readonly ModelMessage[];
    readonly getCurrentTurnMessages?: () => readonly ModelMessage[];
  },
): ResultType<CoreNamedClaudeRuntime, CoreClaudeAttemptMutationError> {
  const { store, requestClient } = input;
  const sourceMessages =
    input.sourceMessages ??
    decodeStoredContinuationModelMessages(input.sourceTranscript?.messages ?? []) ??
    [];
  const sourceModelHash = hashCanonicalMessagesV1(sourceMessages).hash;
  const sourceStoredHash = hashCanonicalStoredMessagesV2(
    input.sourceTranscript?.messages ?? [],
  ).match({
    ok: (digest) => digest.hash,
    err: () => "invalid-stored-source-transcript",
  });
  const sourceBindingResult = store.getCoreNamedClaudeSessionBinding({
    providerId: input.providerId,
    requestClient,
    lilacSessionId: input.sessionId,
  });
  if (sourceBindingResult.isErr()) return Result.err(sourceBindingResult.error);
  const sourceBinding = sourceBindingResult.value;
  const shouldReplayHistoricalPrefix = shouldReplayCoreNamedHistory({
    sourceTranscript: input.sourceTranscript,
    targetFamily: "claude-code",
  });

  const bindingIsCompatible = (
    binding: CoreNamedClaudeSessionBinding,
    canonicalMessages: readonly ModelMessage[],
  ): boolean =>
    input.sourceTranscript?.providerState?.lastFamily === "claude-code" &&
    binding.terminalRequestId === input.sourceTranscript.requestId &&
    binding.canonicalHeadHash === sourceStoredHash &&
    binding.canonicalMessageCount === sourceMessages.length &&
    binding.executionScopeHashVersion === 1 &&
    binding.executionScopeHash === input.executionScopeHash &&
    binding.nativeCwd === input.executionCwd &&
    binding.canonicalMessageCount <= canonicalMessages.length &&
    hashCanonicalMessagesV1(canonicalMessages.slice(0, binding.canonicalMessageCount)).hash ===
      sourceModelHash;

  const { takeSelectedPayload, ...runtime } = createClaudeContinuationRuntime<
    CoreNamedClaudeSessionBinding,
    CoreNamedClaudeTerminal
  >({
    run: input,
    requestClient,
    sourceBinding,
    bindingHead: sourceBinding?.canonicalHeadHash ?? null,
    store: {
      reserve: (attempt) =>
        store.reserveCoreNamedClaudeSessionAttempt({ ...attempt, requestClient }),
      recordOutcome: (outcome) =>
        store.recordCoreNamedClaudeSessionAttemptOutcome({ ...outcome, requestClient }),
      getAttempt: (attempt) =>
        store.getCoreNamedClaudeSessionAttempt({ ...attempt, requestClient }),
      promote: (attempt) =>
        store.promoteCoreNamedClaudeSessionBinding({ ...attempt, requestClient }),
    },
    select: (canonicalMessages) => {
      if (sourceBinding && bindingIsCompatible(sourceBinding, canonicalMessages)) {
        return { binding: sourceBinding, reason: "exact-binding" };
      }
      if (sourceBinding) return { binding: null, reason: "binding-mismatch" };
      return {
        binding: null,
        reason: shouldReplayHistoricalPrefix ? "provider-history-replay" : "missing-binding",
      };
    },
    replaysHistory: () => shouldReplayHistoricalPrefix,
    verifyTerminal: ({
      terminalTranscript,
      canonicalMessages,
      storedCanonicalMessages,
      providerState,
    }) => {
      const terminalStoredHash = (
        storedCanonicalMessages
          ? Result.ok(storedCanonicalMessages)
          : projectStoredMessagesV1(canonicalMessages)
      )
        .andThen((messages) => hashCanonicalStoredMessagesV2(messages))
        .match({
          ok: (digest) => digest.hash,
          err: () => "invalid-stored-terminal-transcript",
        });
      const terminalTranscriptMatches = storedCanonicalMessages
        ? hashCanonicalStoredMessagesV2(terminalTranscript.messages).match({
            ok: (terminalDigest) =>
              hashCanonicalStoredMessagesV2(storedCanonicalMessages).match({
                ok: (canonicalDigest) => canonicalDigest.hash === terminalDigest.hash,
                err: () => false,
              }),
            err: () => false,
          })
        : true;
      if (
        terminalTranscript.messages.length !== canonicalMessages.length ||
        !terminalTranscriptMatches
      ) {
        return null;
      }
      return (publication) =>
        store.publishCoreNamedClaudeSuccess({
          ...publication,
          requestClient,
          terminalRequestId: terminalTranscript.requestId,
          terminalCanonicalHeadHash: terminalStoredHash,
          terminalCanonicalMessageCount: canonicalMessages.length,
          providerState,
        });
    },
  });

  return Result.ok({
    ...runtime,
    prepareHistoryView: (canonicalMessages) => {
      const selected = takeSelectedPayload();
      return prepareCoreNamedHistoryView({
        canonicalMessages,
        sourceMessages,
        currentTurnMessages: input.getCurrentTurnMessages?.() ?? [],
        replayHistoricalPrefix: selected
          ? selected.mode === "full" && selected.fresh && shouldReplayHistoricalPrefix
          : shouldReplayHistoricalPrefix,
        targetFamily: "claude-code",
        modelSpecifier: input.modelSpecifier,
      });
    },
  });
}
