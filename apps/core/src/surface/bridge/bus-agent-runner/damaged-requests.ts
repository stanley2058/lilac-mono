import { lilacEventTypes, type LilacMessageForTopic } from "@stanley2058/lilac-event-bus";
import {
  readDamagedCoreRequest,
  type DamagedRequestDelivery,
} from "@stanley2058/lilac-request-delivery";
import { parseGithubRequestId } from "@stanley2058/lilac-surface-contracts/github/github-ids";
import { parseRequestId } from "@stanley2058/lilac-surface-contracts/request-ids";
import type { WorkflowRequestHint } from "./raw";

type CmdRequestMessage = Extract<
  LilacMessageForTopic<"cmd.request">,
  { type: typeof lilacEventTypes.CmdRequestMessage }
>;
type Route = {
  readonly session_id: string;
  readonly request_client: "discord" | "github" | "unknown";
};
/** The step of a workflow that waits for the request. */
type WorkflowStep = WorkflowRequestHint & { readonly sessionId: string };

function routeOfRequestId(requestId: string): Route | null {
  const github = parseGithubRequestId({ requestId });
  if (github) return { session_id: github.sessionId, request_client: "github" };
  const parsed = parseRequestId(requestId);
  switch (parsed?.kind) {
    case "queued":
      return routeOfRequestId(parsed.requestId);
    case "discord_message":
    case "discord_slash":
      return { session_id: parsed.channelId, request_client: "discord" };
    default:
      return null;
  }
}

function routeOfStep(step: WorkflowStep | null): Route | null {
  return step && { session_id: step.sessionId, request_client: "unknown" };
}

function hintOfStep({ runId, operationId, dispatchEpoch }: WorkflowStep): WorkflowRequestHint {
  return { runId, operationId, dispatchEpoch };
}

/** The request as far as it is needed to tell of its end, or `null` when nothing names who waits for it. */
export function messageOfDamagedRequest(
  request: DamagedRequestDelivery,
  workflow: WorkflowStep | null,
): CmdRequestMessage | null {
  const { requestDeliveryId, requestId } = request;
  const stored = readDamagedCoreRequest(request);
  const headers = stored?.headers ?? routeOfStep(workflow) ?? routeOfRequestId(requestId);
  if (!headers) return null;
  const empty = { requestDeliveryId, queue: "prompt" as const, messages: [] };
  return {
    id: requestDeliveryId,
    topic: "cmd.request",
    type: lilacEventTypes.CmdRequestMessage,
    ts: Date.now(),
    key: requestId,
    headers: { ...headers, request_id: requestId },
    data: workflow
      ? { ...empty, raw: { workflow: hintOfStep(workflow) } }
      : (stored?.data ?? empty),
  };
}
