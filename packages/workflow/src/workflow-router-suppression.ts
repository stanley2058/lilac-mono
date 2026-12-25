import type { EvtAdapterMessageCreatedData } from "@stanley2058/lilac-event-bus";

import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import type { DurableWorkflowStore } from "./durable-workflow-store";

/** Resolves the waits that the message answers when the wait resolver has not seen it yet. */
export function shouldSuppressRouterForWorkflowReply(input: {
  store: DurableWorkflowStore;
  event: EvtAdapterMessageCreatedData;
  now?: number;
}): { suppress: boolean; reason?: string } {
  const { consumedBy } = adaptToolResultToHost(
    input.store.decideAdapterReply({
      event: input.event,
      cursor: null,
      now: input.now ?? Date.now(),
    }),
  );
  if (!consumedBy) return { suppress: false };
  return {
    suppress: true,
    reason: `workflow:${consumedBy.runId}:${consumedBy.operationId}:consumed`,
  };
}
