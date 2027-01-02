import { historyProviderFamilySchema, isGeneratedMessage } from "@stanley2058/lilac-agent";
import { shouldReplayCorePrimaryHistory } from "../../../agent/core-primary-continuation";
import {
  createFreshOnlyLineage,
  type RunCorePrimaryLineage,
} from "@stanley2058/lilac-event-bus/run-primary-lineage";
import { type ModelMessage } from "ai";
import { isDeepStrictEqual } from "node:util";
import {
  buildCoreLineageManifestV2,
  corePrimaryLineageV2Schema,
  decodeCorePrimaryLineageV2,
  extendCoreLineagePrefixDigestV2,
  type AdapterPlatform,
  type CoreLineageManifestV2,
  type CorePrimaryLineageV2,
  type StoredMessageV1,
} from "@stanley2058/lilac-event-bus";
import { type HistoryProviderState } from "@stanley2058/lilac-agent";
import {
  REGROUPED_SURFACE_LINEAGE,
  type TranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";
import { projectStoredMessagesV1 } from "@stanley2058/lilac-transcript/stored-message-materialization";
import { hashCanonicalStoredMessagesV2 } from "@stanley2058/lilac-transcript/transcript-persistence-codec";
import { type AgentRunProfile } from "./raw";
import { unwrapOrSignalHostFailure } from "./errors";
import { resolveCorePrimaryLoadedCatalogIds } from "./lineage-tool-authority";

export function validateCorePrimaryLineageAtRunnerIntake(input: {
  requestClient: AdapterPlatform;
  sessionId?: string;
  runProfile: AgentRunProfile;
  messages: readonly StoredMessageV1[];
  corePrimaryLineage: unknown;
  transcriptStore?: TranscriptStore;
}): RunCorePrimaryLineage | undefined {
  if (input.requestClient !== "discord" || input.runProfile !== "primary") return undefined;
  const fallbackCurrentCanonicalStart = Math.max(
    0,
    input.messages.findLastIndex(
      (message) => message.role === "user" && !isGeneratedMessage(message),
    ),
  );
  if (input.corePrimaryLineage === undefined) {
    return createFreshOnlyLineage("missing-manifest", fallbackCurrentCanonicalStart);
  }
  const decoded = decodeCorePrimaryLineageV2(input.corePrimaryLineage, input.messages);
  if (decoded.isErr()) {
    return createFreshOnlyLineage("malformed-or-unaligned-manifest", fallbackCurrentCanonicalStart);
  }
  const lineage = decoded.value;
  if (lineage.state !== "complete") return lineage;
  if (!input.sessionId) {
    return createFreshOnlyLineage("missing-lineage-scope", lineage.currentCanonicalStart);
  }
  return verifyCorePrimaryLineageReferences({
    lineage,
    sessionId: input.sessionId,
    transcriptStore: input.transcriptStore,
  });
}

/**
 * A message deletion or transcript retention can remove a referenced row while the run works, and the
 * store refuses a transcript whose lineage points at a missing row.
 */
export function verifyCorePrimaryLineageReferences(input: {
  lineage: RunCorePrimaryLineage | undefined;
  sessionId: string;
  transcriptStore?: TranscriptStore;
}): RunCorePrimaryLineage | undefined {
  const { lineage } = input;
  if (lineage?.state !== "complete") return lineage;
  if (!input.transcriptStore?.validateCorePrimaryLineageReferences) {
    return createFreshOnlyLineage("lineage-store-unavailable", lineage.currentCanonicalStart);
  }
  const invalidReason = input.transcriptStore.validateCorePrimaryLineageReferences({
    manifest: lineage,
    requestClient: "discord",
    sessionId: input.sessionId,
    surfaceId: `discord:${input.sessionId}`,
  });
  if (invalidReason.isErr()) {
    return createFreshOnlyLineage("lineage-store-unavailable", lineage.currentCanonicalStart);
  }
  if (!invalidReason.value) return lineage;
  const freshOnly = createFreshOnlyLineage(invalidReason.value, lineage.currentCanonicalStart);
  if (invalidReason.value !== REGROUPED_SURFACE_LINEAGE) return freshOnly;
  return { ...freshOnly, verifiedHistory: verifyCompleteHistory(lineage, input.transcriptStore) };
}

export function verifyCompleteHistory(
  lineage: CoreLineageManifestV2,
  transcriptStore: TranscriptStore,
) {
  // A deferred batch can hold replies after the current start, and the saved provider state
  // describes those too.
  const historicalEnd = lineage.segments.at(-1)?.canonicalEnd ?? 0;
  return {
    compatibleFamilies: historyProviderFamilySchema.options.filter(
      (targetFamily) =>
        !shouldReplayCorePrimaryHistory({
          lineage,
          canonicalMessages: [],
          historicalEnd,
          store: transcriptStore,
          targetFamily,
        }),
    ),
    loadedCatalogIds: resolveCorePrimaryLoadedCatalogIds({ lineage, transcriptStore }),
  };
}

/**
 * The end of the run's input in its transcript. The manifest and the saved response slice must
 * together hold every canonical message, so the slice has to start there.
 */
export function corePrimaryLineageInputEnd(lineage: RunCorePrimaryLineage | undefined) {
  return lineage?.state === "complete" ? lineage.segments.at(-1)?.canonicalEnd : undefined;
}

/** A restarted run keeps its lineage while its checkpoint still begins with the lineage's input. */
export function recoverCorePrimaryLineage(input: {
  lineage: RunCorePrimaryLineage | undefined;
  checkpoint: readonly StoredMessageV1[];
}): RunCorePrimaryLineage {
  // A complete lineage counts from the input it began with, and its checkpoint may lack that.
  const degraded = degradeCorePrimaryLineageForMutation(
    "restart-recovery-checkpoint",
    input.lineage?.state === "fresh-only" ? input.lineage.currentCanonicalStart : 0,
  );
  const inputEnd = corePrimaryLineageInputEnd(input.lineage);
  if (inputEnd === undefined) return degraded;
  return decodeCorePrimaryLineageV2(input.lineage, input.checkpoint.slice(0, inputEnd)).unwrapOr(
    degraded,
  );
}

/** Joins the lineages of entries whose messages were joined in the same order. */
export function joinCorePrimaryLineages(
  first: RunCorePrimaryLineage | undefined,
  rest: readonly (RunCorePrimaryLineage | undefined)[],
): RunCorePrimaryLineage {
  const degraded = () =>
    degradeCorePrimaryLineageForMutation("queued-request-coalesced", first?.currentCanonicalStart);
  if (first?.state !== "complete") return degraded();
  const segments: CoreLineageManifestV2["segments"] = [...first.segments];
  for (const lineage of rest) {
    if (lineage?.state !== "complete") return degraded();
    segments.push(...lineage.segments);
  }
  return buildCoreLineageManifestV2(segments, {
    currentSegmentIndex: first.segments.findIndex(
      ({ canonicalStart }) => canonicalStart === first.currentCanonicalStart,
    ),
  }).unwrapOr(degraded());
}

/**
 * Several runs can share a request ID, but the store keeps the first lineage of a request and
 * refuses another one. A later run saves without its own.
 */
export function resolveTerminalCorePrimaryLineage(input: {
  lineage: RunCorePrimaryLineage | undefined;
  requestId: string;
  sessionId: string;
  transcriptStore: TranscriptStore;
}): RunCorePrimaryLineage | undefined {
  const lineage = verifyCorePrimaryLineageReferences(input);
  if (lineage?.state !== "complete") return lineage;
  const stored = input.transcriptStore
    .getCorePrimaryLineageManifest?.({ requestId: input.requestId })
    .unwrapOr(null);
  if (!stored || isDeepStrictEqual(stored, lineage)) return lineage;
  return {
    ...createFreshOnlyLineage("request-lineage-already-saved", lineage.currentCanonicalStart),
    verifiedHistory: verifyCompleteHistory(lineage, input.transcriptStore),
  };
}

/** Recovery discards verified history, and the checkpoint schema rejects it. */
export function checkpointCorePrimaryLineage(lineage: RunCorePrimaryLineage): CorePrimaryLineageV2 {
  if (lineage.state === "complete") return lineage;
  return createFreshOnlyLineage(lineage.reason, lineage.currentCanonicalStart);
}

export function degradeCorePrimaryLineageForMutation(
  reason: string,
  currentCanonicalStart = 0,
): CorePrimaryLineageV2 {
  return createFreshOnlyLineage(reason, currentCanonicalStart);
}

export function corePrimaryLineageHasCompactionCheckpoint(
  lineage: CorePrimaryLineageV2 | undefined,
): boolean {
  return (
    lineage?.state === "complete" &&
    lineage.segments.some((segment) => segment.atoms.some((atom) => atom.kind === "checkpoint"))
  );
}

const AUTO_INJECTED_THREAD_SEARCH_LINEAGE_SOURCE = "conversation-thread-auto-inject";

export function appendGeneratedContextLineage(input: {
  lineage: RunCorePrimaryLineage | undefined;
  /** Stored form: the lineage cannot align with messages whose attachments are loaded as files. */
  canonicalMessages: readonly StoredMessageV1[];
  injectedMessages: readonly ModelMessage[];
  source?: "conversation-thread-auto-inject" | "heartbeat-context" | "restart-context";
}): RunCorePrimaryLineage {
  if (input.lineage?.state === "fresh-only") {
    return { ...input.lineage, reason: "synthetic-thread-search-insertion" };
  }
  const parsedShape = corePrimaryLineageV2Schema.safeParse(input.lineage);
  const fallbackCurrentCanonicalStart = parsedShape.success
    ? parsedShape.data.currentCanonicalStart
    : Math.max(
        0,
        input.canonicalMessages.findLastIndex(
          (message) => message.role === "user" && !isGeneratedMessage(message),
        ),
      );
  const failClosed = () =>
    degradeCorePrimaryLineageForMutation(
      "synthetic-thread-search-insertion",
      fallbackCurrentCanonicalStart,
    );

  const decoded = decodeCorePrimaryLineageV2(input.lineage, input.canonicalMessages);
  if (decoded.isErr()) return failClosed();
  const lineage = decoded.value;
  if (lineage.state !== "complete" || input.injectedMessages.length === 0) {
    return failClosed();
  }
  const previous = lineage.segments.at(-1);
  if (!previous || previous.canonicalEnd !== input.canonicalMessages.length) {
    return failClosed();
  }

  const preparedInjected = projectStoredMessagesV1(input.injectedMessages).andThen((messages) =>
    hashCanonicalStoredMessagesV2(messages).map((digest) => ({
      messages,
      messageDigest: digest.hash,
    })),
  );
  if (preparedInjected.isErr()) return failClosed();
  const prepared = preparedInjected.value;
  const atom = {
    kind: "synthetic" as const,
    source: input.source ?? AUTO_INJECTED_THREAD_SEARCH_LINEAGE_SOURCE,
    messageDigest: prepared.messageDigest,
  };
  const cumulativeAtomCount = previous.cumulativeAtomCount + 1;
  const extended = extendCoreLineagePrefixDigestV2(
    previous.cumulativePrefixDigest,
    cumulativeAtomCount,
    atom,
  );
  if (extended.isErr()) return failClosed();
  const candidate = {
    ...lineage,
    segments: [
      ...lineage.segments,
      {
        atoms: [atom],
        canonicalMessages: prepared.messages,
        canonicalStart: previous.canonicalEnd,
        canonicalEnd: previous.canonicalEnd + input.injectedMessages.length,
        cumulativeAtomCount,
        cumulativePrefixDigest: extended.value,
      },
    ],
  };
  const parsed = decodeCorePrimaryLineageV2(candidate, [
    ...input.canonicalMessages,
    ...prepared.messages,
  ]);
  if (parsed.isErr()) return failClosed();
  return parsed.value.state === "complete" ? parsed.value : failClosed();
}

export function mapCorePrimaryCompactionCurrentCanonicalStart(input: {
  previousCurrentCanonicalStart: number;
  replacement: {
    originalSuffixStart: number;
    replacementSuffixStart: number;
    replacementMessageCount: number;
  };
}): number {
  const retainedOffset =
    input.previousCurrentCanonicalStart - input.replacement.originalSuffixStart;
  if (retainedOffset < 0) return 0;
  return Math.min(
    input.replacement.replacementMessageCount,
    input.replacement.replacementSuffixStart + retainedOffset,
  );
}

export function persistedCompleteLineage(lineage: RunCorePrimaryLineage | undefined): {
  corePrimaryLineage?: CoreLineageManifestV2;
} {
  return lineage?.state === "complete" ? { corePrimaryLineage: lineage } : {};
}

export function requireStoredMessageHash(messages: readonly StoredMessageV1[]): string {
  return unwrapOrSignalHostFailure(hashCanonicalStoredMessagesV2(messages)).hash;
}

export function resolveCorePrimaryTranscriptProviderState(input: {
  targetFamily: HistoryProviderState["lastFamily"];
  lineage?: RunCorePrimaryLineage;
  transcriptStore?: TranscriptStore;
}): HistoryProviderState {
  const lineage = input.lineage;
  let containsCrossFamilyTurns =
    lineage?.state !== "complete" &&
    !lineage?.verifiedHistory?.compatibleFamilies.includes(input.targetFamily);
  if (lineage?.state === "complete") {
    for (const segment of lineage.segments) {
      const atom = segment.atoms[0];
      if (!atom) {
        containsCrossFamilyTurns = true;
        continue;
      }
      if (atom.kind === "request") {
        const transcript = input.transcriptStore?.getRequestTranscript?.({
          requestId: atom.requestId,
        });
        const state = transcript?.match({
          ok: (value) => value?.providerState,
          err: () => undefined,
        });
        if (
          !state ||
          state.lastFamily !== atom.providerFamily ||
          state.containsCrossFamilyTurns !== atom.containsCrossFamilyTurns ||
          state.lastFamily !== input.targetFamily ||
          state.containsCrossFamilyTurns
        ) {
          containsCrossFamilyTurns = true;
        }
        continue;
      }
      if (atom.kind === "checkpoint") {
        const transcript = input.transcriptStore?.getRequestTranscript?.({
          requestId: atom.requestId,
        });
        const state = transcript?.match({
          ok: (value) => value?.providerState,
          err: () => undefined,
        });
        if (!state || state.lastFamily !== input.targetFamily || state.containsCrossFamilyTurns) {
          containsCrossFamilyTurns = true;
        }
        continue;
      }
      if (
        segment.canonicalMessages.some(
          (message) => message.role === "assistant" || message.role === "tool",
        )
      ) {
        containsCrossFamilyTurns = true;
      }
    }
  }
  return {
    lastFamily: input.targetFamily,
    containsCrossFamilyTurns,
  };
}
