import { z } from "zod";

import { EventDeadLetterNotReady, type EventDeadLetterAcceptFailed } from "./event-dead-letter";
import type {
  EventDeliveryDoneError,
  EventDeliveryStartFailed,
  EventDeliveryStopFailed,
  EventFetchContractInvalid,
  EventFetchTransportFailed,
  EventPublishContractInvalid,
  EventPublishTransportFailed,
} from "./event-delivery";

export type EventBusFailure =
  | EventDeadLetterAcceptFailed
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
  "Command aborted due to connection close",
  "Command timed out",
  "Connection is closed.",
  "Stream isn't writeable and enableOfflineQueue options is false",
]);
/** Redis answers these while it loads its data, changes its role, or has no room to write. */
const TEMPORARY_REPLY = /^(?:CLUSTERDOWN|LOADING|MASTERDOWN|MISCONF|OOM|READONLY|TRYAGAIN)\b/u;

const redisErrorSchema = z.object({
  name: z.string(),
  message: z.string(),
  code: z.string().optional(),
});

/** Whether the same operation can still succeed later without a change to what it asks for. */
export function isEventBusUnavailable(error: EventBusFailure): boolean {
  if (error._tag === "EventPublishTransportFailed" && error.pending) return true;
  if (!("cause" in error)) return false;
  return EventDeadLetterNotReady.is(error.cause) || isRedisUnavailable(error.cause);
}

/** The same question about what ioredis rejects a command with. */
export function isRedisUnavailable(cause: unknown): boolean {
  const redisError = redisErrorSchema.safeParse(cause);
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
