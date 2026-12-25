import {
  type EventPublishContractInvalid,
  type EventPublishTransportFailed,
} from "./event-delivery";
import { Result, type Result as ResultType } from "better-result";

type EventPublishError = EventPublishContractInvalid | EventPublishTransportFailed;

export function adaptEventPublishResultToHost<T>(result: ResultType<T, EventPublishError>): T {
  const outcome = result.match<
    | { readonly kind: "ok"; readonly value: T }
    | { readonly kind: "error"; readonly error: EventPublishError }
  >({
    ok: (value) => ({ kind: "ok", value }),
    err: (error) => ({ kind: "error", error }),
  });
  if (outcome.kind === "ok") return outcome.value;
  switch (outcome.error._tag) {
    case "EventPublishContractInvalid":
    case "EventPublishTransportFailed":
      throw outcome.error;
  }
}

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
