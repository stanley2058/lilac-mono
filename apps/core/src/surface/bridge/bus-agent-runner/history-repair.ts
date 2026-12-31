import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import {
  createFreshOnlyLineage,
  type RunCorePrimaryLineage,
} from "@stanley2058/lilac-event-bus/run-primary-lineage";
import { formatBridgeLogContext } from "@stanley2058/lilac-surface-contracts/bridge-log";
import { repairStoredToolExchanges } from "@stanley2058/lilac-transcript/stored-tool-exchanges";
import type { TranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import type { Logger } from "@stanley2058/simple-module-logger";
import { verifyCompleteHistory } from "./lineage";

/** Returns null when a run can use the history as it is stored. */
export function repairLoadedHistory(input: {
  messages: readonly StoredMessageV1[];
  corePrimaryLineage?: RunCorePrimaryLineage;
  transcriptStore?: TranscriptStore;
  logger: Logger;
  requestId: string;
  sessionId: string;
}): { messages: StoredMessageV1[]; corePrimaryLineage?: RunCorePrimaryLineage } | null {
  const repair = repairStoredToolExchanges(input.messages);
  if (!repair) return null;
  input.logger.warn(
    "agent run repaired the tool calls of its stored history",
    formatBridgeLogContext({
      requestId: input.requestId,
      sessionId: input.sessionId,
      repeatedCallIds: repair.repeatedCallIds.join(" "),
      orphanResultIds: repair.orphanResultIds.join(" "),
      unansweredCallIds: repair.unansweredCallIds.join(" "),
    }),
  );
  const { corePrimaryLineage: lineage, transcriptStore } = input;
  if (!lineage) return { messages: repair.messages };
  const verifiedHistory =
    lineage.state === "complete" && transcriptStore
      ? verifyCompleteHistory(lineage, transcriptStore)
      : undefined;
  return {
    messages: repair.messages,
    corePrimaryLineage: {
      ...(lineage.state === "complete"
        ? createFreshOnlyLineage("repaired-tool-exchanges")
        : lineage),
      currentCanonicalStart: repair.positionOf(lineage.currentCanonicalStart),
      ...(verifiedHistory ? { verifiedHistory } : {}),
    },
  };
}
