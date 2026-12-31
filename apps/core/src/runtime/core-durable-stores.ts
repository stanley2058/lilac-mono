import type { SqliteTranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import type { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";

export function openCoreDurableStoresInStartupOrder(input: {
  readonly openTranscript: () => void;
  readonly openDiscordSearch?: () => void;
  readonly openDiscordSurface?: () => void;
  readonly openConversationThread?: () => void;
  readonly openDiscovery?: () => void;
  readonly openWorkflow: () => void;
}): void {
  input.openTranscript();
  input.openDiscordSearch?.();
  input.openDiscordSurface?.();
  input.openConversationThread?.();
  input.openDiscovery?.();
  input.openWorkflow();
}

/** Only after every store has opened, because a start that fails before must leave their contents as they are. */
export function recoverCoreDurableStores(stores: {
  readonly transcriptStore: SqliteTranscriptStore | null;
  readonly workflowStore: DurableWorkflowStore | null;
}): void {
  stores.transcriptStore?.initializeStartupRecovery();
  stores.workflowStore?.releaseClaimsOfEndedProcess();
}
