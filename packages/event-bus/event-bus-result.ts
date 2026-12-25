import {
  type EventPublishContractInvalid,
  type EventPublishTransportFailed,
} from "./event-delivery";
import { Result, type Result as ResultType } from "better-result";

type EventPublishError = EventPublishContractInvalid | EventPublishTransportFailed;

/** Core still publishes a pending request, so a producer must not undo or repeat it. */
export function acceptPendingPublication<T>(
  result: ResultType<T, EventPublishError>,
): ResultType<T | undefined, EventPublishError> {
  return result.match<ResultType<T | undefined, EventPublishError>>({
    ok: (value) => Result.ok(value),
    err: (error) =>
      error._tag === "EventPublishTransportFailed" && error.pending
        ? Result.ok(undefined)
        : Result.err(error),
  });
}
