import { z } from "zod";

import type {
  EventDeliveryDoneError,
  EventDeliveryStartFailed,
  EventDeliveryStopFailed,
  EventFetchContractInvalid,
  EventFetchTransportFailed,
  EventPublishContractInvalid,
  EventPublishTransportFailed,
} from "@stanley2058/lilac-event-bus";

export type WorkflowBusFailure =
  | EventDeliveryDoneError
  | EventDeliveryStartFailed
  | EventDeliveryStopFailed
  | EventFetchContractInvalid
  | EventFetchTransportFailed
  | EventPublishContractInvalid
  | EventPublishTransportFailed;

const CONNECTION_ERROR_CODES = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
]);
/** What ioredis gives a command that it could not send or that got no answer. */
const CONNECTION_ERROR_MESSAGES = new Set([
  "Command timed out",
  "Connection is closed.",
  "Stream isn't writeable and enableOfflineQueue options is false",
]);
/** Redis answers these while it loads its data or changes its role. */
const TEMPORARY_REPLY = /^(?:CLUSTERDOWN|LOADING|MASTERDOWN|READONLY|TRYAGAIN)\b/u;

const redisErrorSchema = z.object({
  name: z.string(),
  message: z.string(),
  code: z.string().optional(),
});

/** Whether the same operation can still succeed later without a change to what it asks for. */
export function isWorkflowBusUnavailable(error: WorkflowBusFailure): boolean {
  if (error._tag === "EventPublishTransportFailed" && error.pending) return true;
  if (!("cause" in error)) return false;
  const redisError = redisErrorSchema.safeParse(error.cause);
  return redisError.success && isRedisOutage(redisError.data);
}

function isRedisOutage({ name, message, code }: z.infer<typeof redisErrorSchema>): boolean {
  return (
    name === "MaxRetriesPerRequestError" ||
    CONNECTION_ERROR_MESSAGES.has(message) ||
    TEMPORARY_REPLY.test(message) ||
    (code !== undefined && CONNECTION_ERROR_CODES.has(code))
  );
}
