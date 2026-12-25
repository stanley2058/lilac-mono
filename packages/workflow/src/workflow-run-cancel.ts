import {
  lilacEventTypes,
  type EventPublishContractInvalid,
  type EventPublishTransportFailed,
  type LilacBus,
} from "@stanley2058/lilac-event-bus";
import { normalizeRequestDeliveryId } from "@stanley2058/lilac-event-bus/request-delivery-id";
import { Result, type Result as ResultType } from "better-result";

import type { DurableWorkflowReadError, DurableWorkflowStore } from "./durable-workflow-store";
import type { WorkflowRun } from "./workflow-domain";
import type { WorkflowProgressCardService } from "./workflow-progress-projector";

export type WorkflowRunCancellation = {
  readonly run: WorkflowRun | null;
  readonly changed: boolean;
};

/** The store keeps each cancel until it is sent, so what fails here is sent by a later call. */
export async function sendPendingCancellations(
  store: Pick<
    DurableWorkflowStore,
    "pendingCancellations" | "hasPendingCancellation" | "completeCancellation"
  >,
  bus: LilacBus,
): Promise<readonly (EventPublishContractInvalid | EventPublishTransportFailed)[]> {
  const failures: (EventPublishContractInvalid | EventPublishTransportFailed)[] = [];
  for (const intent of store.pendingCancellations()) {
    // The run can resume while an earlier cancel is being sent.
    if (!store.hasPendingCancellation(intent.deliveryId)) continue;
    const published = await bus.publish(
      lilacEventTypes.CmdRequestMessage,
      {
        requestDeliveryId: normalizeRequestDeliveryId("workflow-cancel", intent.deliveryId),
        queue: "interrupt",
        messages: [],
        raw: {
          cancel: true,
          cancelQueued: true,
          ...(intent.dispatchEpoch ? { workflowDispatchEpoch: intent.dispatchEpoch } : {}),
        },
      },
      {
        headers: {
          request_id: intent.requestId,
          session_id: intent.sessionId,
          request_client: "unknown",
        },
      },
    );
    published.match({
      ok: () => store.completeCancellation(intent.deliveryId),
      err: (error) => failures.push(error),
    });
  }
  return failures;
}

/** A terminal run is returned unchanged. */
export async function cancelWorkflowRun(input: {
  readonly store: DurableWorkflowStore;
  readonly bus?: LilacBus;
  readonly progressCards?: Pick<WorkflowProgressCardService, "requestProjection">;
  readonly run: WorkflowRun;
  readonly detail: string;
  readonly now: number;
}): Promise<ResultType<WorkflowRunCancellation, DurableWorkflowReadError | Error>> {
  return Result.gen(async function* () {
    const { store, bus, run, now } = input;
    if (["succeeded", "failed", "cancelled"].includes(run.state))
      return Result.ok({ run, changed: false });
    const cancelled = store.cancelRunAndChildren({ runId: run.runId, now, detail: input.detail });
    const changed = cancelled?.state === "cancelled";
    if (bus) await sendPendingCancellations(store, bus);
    if (changed && cancelled) {
      if (bus)
        yield* Result.await(
          bus.publish(lilacEventTypes.EvtWorkflowRunChanged, {
            runId: cancelled.runId,
            revisionId: cancelled.revisionId,
            state: cancelled.state,
            previousState: run.state,
            detail: cancelled.terminalDetail ?? undefined,
            ts: now,
          }),
        );
      input.progressCards?.requestProjection(cancelled.runId);
    }
    return Result.ok({ run: cancelled, changed });
  });
}
