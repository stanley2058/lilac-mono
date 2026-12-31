import type { RequestDeliveryInputMessage } from "@stanley2058/lilac-request-delivery";
import { formatDiscordMessageRequestId } from "@stanley2058/lilac-surface-contracts/request-ids";
import { Result } from "better-result";

import type { DiscordRequestDeliveryPort } from "../../src/discord-request-router/publish";

export type TestRequestDelivery = Pick<DiscordRequestDeliveryPort, "prepareAndPublish"> &
  Partial<DiscordRequestDeliveryPort>;

/** Knows the messages of the requests that it has prepared, as the request delivery store does. */
export function withMessages(port: TestRequestDelivery): DiscordRequestDeliveryPort {
  const known = new Map<string, RequestDeliveryInputMessage>();
  return {
    findMessage: (message) => Result.ok(known.get(formatDiscordMessageRequestId(message)) ?? null),
    withdrawMessage: (message) => {
      known.set(formatDiscordMessageRequestId(message), { kind: "withdrawn" });
      return Result.ok(undefined);
    },
    hasUnfinishedRequest: (requestId) =>
      Result.ok(
        [...known.values()].some((one) => "requestId" in one && one.requestId === requestId),
      ),
    ...port,
    prepareAndPublish: async (request) => {
      const { requestDeliveryId, requestId, inputMessageKeys = [] } = request;
      const published = await port.prepareAndPublish(request);
      if (published.unwrapOr("already-handled") === "already-handled") return published;
      for (const key of inputMessageKeys)
        known.set(key, { kind: "request", requestDeliveryId, requestId, hasEnded: false });
      return published;
    },
  };
}
