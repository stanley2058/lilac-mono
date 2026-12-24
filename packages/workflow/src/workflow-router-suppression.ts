import type { EvtAdapterMessageCreatedData } from "@stanley2058/lilac-event-bus";

import {
  DurableWorkflowStore,
  signalDurableWorkflowReadErrorToHost,
} from "./durable-workflow-store";

/** Resolves the waits that the message answers when the wait resolver has not seen it yet. */
export function shouldSuppressRouterForWorkflowReply(input: {
  store: DurableWorkflowStore;
  event: EvtAdapterMessageCreatedData;
  now?: number;
}): { suppress: boolean; reason?: string } {
  const readDecision = input.store
    .decideAdapterReply({ event: input.event, cursor: null, now: input.now ?? Date.now() })
    .match({
      ok: (value) => () => value,
      err: (error) => () => signalDurableWorkflowReadErrorToHost(error),
    });
  const { consumedBy } = readDecision();
  if (!consumedBy) return { suppress: false };
  return {
    suppress: true,
    reason: `workflow:${consumedBy.runId}:${consumedBy.operationId}:consumed`,
  };
}
