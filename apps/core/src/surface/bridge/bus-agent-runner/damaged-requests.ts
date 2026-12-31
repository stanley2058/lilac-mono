import { lilacEventTypes, type LilacMessageForTopic } from "@stanley2058/lilac-event-bus";
import {
  readDamagedCoreRequest,
  type DamagedRequestDelivery,
} from "@stanley2058/lilac-request-delivery";
import { parseGithubRequestId } from "@stanley2058/lilac-surface-contracts/github/github-ids";
import { parseRequestId } from "@stanley2058/lilac-surface-contracts/request-ids";

type CmdRequestMessage = Extract<
  LilacMessageForTopic<"cmd.request">,
  { type: typeof lilacEventTypes.CmdRequestMessage }
>;
type Route = { readonly session_id: string; readonly request_client: "discord" | "github" };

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

/** The request as far as it is needed to tell its user of the end, or `null` when nothing names the user. */
export function messageOfDamagedRequest(request: DamagedRequestDelivery): CmdRequestMessage | null {
  const { requestDeliveryId, requestId } = request;
  const stored = readDamagedCoreRequest(request);
  const headers = stored?.headers ?? routeOfRequestId(requestId);
  if (!headers) return null;
  return {
    id: requestDeliveryId,
    topic: "cmd.request",
    type: lilacEventTypes.CmdRequestMessage,
    ts: Date.now(),
    key: requestId,
    headers: { ...headers, request_id: requestId },
    data: stored?.data ?? { requestDeliveryId, queue: "prompt", messages: [] },
  };
}
