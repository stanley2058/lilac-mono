import type { AdapterPlatform } from "@stanley2058/lilac-event-bus";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import type { RequestContext } from "@stanley2058/lilac-surface-contracts/server-tool";
import { isAdapterPlatform } from "@stanley2058/lilac-event-bus/is-adapter-platform";

export type RequiredToolServerHeaders = {
  request_id: string;
  request_delivery_id?: string;
  session_id: string;
  request_client: AdapterPlatform;
};

export class ToolServerContextInvalidError extends TaggedError("ToolServerContextInvalidError")<{
  readonly label: string;
  readonly message: string;
}> {}

export function decodeToolServerHeaders(
  ctx: RequestContext | undefined,
  label: string,
): ResultType<RequiredToolServerHeaders, ToolServerContextInvalidError> {
  const requestId = ctx?.requestId;
  const sessionId = ctx?.sessionId;
  const requestClient = ctx?.requestClient;

  if (!requestId || !sessionId || !requestClient) {
    return Result.err(
      new ToolServerContextInvalidError({
        label,
        message: `${label} tool requires request context (requestId/sessionId/requestClient)`,
      }),
    );
  }

  if (!isAdapterPlatform(requestClient)) {
    return Result.err(
      new ToolServerContextInvalidError({
        label,
        message: `Invalid requestClient '${requestClient}'`,
      }),
    );
  }

  return Result.ok({
    request_id: requestId,
    ...(ctx.requestDeliveryId ? { request_delivery_id: ctx.requestDeliveryId } : {}),
    session_id: sessionId,
    request_client: requestClient,
  });
}
